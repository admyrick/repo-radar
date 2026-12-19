// The scheduled hub cycle:
// 1. GitHub keyword discovery + GraphQL tracked-repo update checks + star-spike detection
// 2. Pluggable 6-channel source adapters (PortMaster, Reddit, RSS, Bluesky, Mastodon, X)
// 3. Cross-source 72h clustering + LLM/heuristic dual-scoring
// 4. Tiered handhelds.wtf Supabase staging & release auto-updates
// 5. 4-channel Discord triage notifications + daily medium-priority digest
import { db, num, bool, nowIso, today, tx } from './db.js';
import { searchRepos, graphql, hasToken } from './github.js';
import { addEvent, blockedOwners, getRepo, onStatusChange } from './repos.js';
import {
  notifyNewRepos,
  notifyEvents,
  notifyHighPriorityClusters,
  sendDailyDigest,
} from './discord.js';
import { pollAllSources } from './adapters/index.js';
import { repoToSignal } from './adapters/githubCatalog.js';
import { ingestSignals } from './clustering.js';
import { autoStageClusters, autoUpdateExistingRelease } from './wtfSync.js';

let running = null;
let currentLog = [];
const log = (msg) => {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  currentLog.push(line);
  console.log('[poller]', msg);
};

export const isRunning = () => !!running;

export function runInfo() {
  const last = db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 1').get();
  const lastOk = db.prepare("SELECT started_at FROM runs WHERE status = 'ok' ORDER BY id DESC LIMIT 1").get();
  const interval = num('poll_interval_minutes') || 180;
  const base = last?.started_at ? Date.parse(last.started_at) : Date.now();
  return {
    running: isRunning(),
    live_log: isRunning() ? currentLog.slice(-40) : null,
    last_run: last || null,
    last_ok_at: lastOk?.started_at || null,
    next_run_at: new Date(base + interval * 60e3).toISOString(),
    interval_minutes: interval,
  };
}

/** Starts a run unless one is in progress. Returns the run promise. */
export function runCycle(trigger = 'schedule', { sourcesOnly = false } = {}) {
  if (running) return running;
  running = (async () => {
    currentLog = [];
    const started = nowIso();
    const runId = Number(db.prepare("INSERT INTO runs(trigger, started_at, status) VALUES(?, ?, 'running')").run(trigger, started).lastInsertRowid);
    const result = { discovered: 0, events: 0, checked: 0, signals_ingested: 0, clusters_updated: 0 };
    let error = null;
    try {
      let newRepos = [];
      let spikeSignals = [];

      if (!sourcesOnly) {
        newRepos = await discover(result);
        if (hasToken()) {
          await checkTracked(result);
        } else {
          log('No GitHub token set: skipping update checks on tracked repos (GraphQL needs a token).');
        }
        const spikeInfo = detectStarSpikes();
        result.events += spikeInfo.count;
        spikeSignals = spikeInfo.signals;
      }

      // Phase 2 Multi-Source Hub Discovery
      log('Polling pluggable multi-source feeds…');
      const sourceSignals = await pollAllSources(log);
      const repoSignals = newRepos.map((r) => repoToSignal(r, { reason: 'github_discovery' }));
      const allSignals = [...repoSignals, ...spikeSignals, ...sourceSignals];

      if (allSignals.length > 0) {
        const clustered = await ingestSignals(allSignals, { scoreNow: true, log });
        result.signals_ingested = clustered.signals_inserted;
        result.clusters_updated = clustered.touched_cluster_ids.length;
        if (clustered.clusters.length > 0) {
          await autoStageClusters(clustered.clusters, log).catch((e) => log(`WTF staging failed: ${e.message}`));
          await notifyHighPriorityClusters(clustered.clusters).catch((e) => log(`Discord (clusters) failed: ${e.message}`));
        }
      }

      if (!sourcesOnly) {
        await notifyNewRepos(newRepos).catch((e) => log(`Discord (new repos) failed: ${e.message}`));
        await notifyEvents().catch((e) => log(`Discord (events) failed: ${e.message}`));
      }
      await sendDailyDigest({ force: false }).catch((e) => log(`Discord (daily digest) failed: ${e.message}`));

      log(`Done: ${result.discovered} repos, ${result.checked} checked, ${result.events} events, ${result.signals_ingested} signals → ${result.clusters_updated} clusters.`);
    } catch (e) {
      error = e;
      log(`Run failed: ${e.message}`);
      console.error(e);
    }
    db.prepare(`
      UPDATE runs
      SET finished_at = ?, status = ?, discovered = ?, events = ?, checked = ?,
          signals_ingested = ?, clusters_updated = ?, log = ?, error = ?
      WHERE id = ?
    `).run(
      nowIso(),
      error ? 'error' : 'ok',
      result.discovered,
      result.events,
      result.checked,
      result.signals_ingested,
      result.clusters_updated,
      currentLog.join('\n'),
      error?.message || null,
      runId,
    );
    db.prepare('DELETE FROM runs WHERE id < ?').run(runId - 200);
    return result;
  })().finally(() => { running = null; });
  return running;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------
const isoNoMs = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, 'Z');

function buildQueries(kw) {
  const overlapMs = 60 * 60e3;
  const sinceNew = kw.last_run_at
    ? Date.parse(kw.last_run_at) - overlapMs
    : Date.now() - num('new_lookback_days') * 86400e3;
  const sinceActive = kw.last_run_at
    ? Date.parse(kw.last_run_at) - overlapMs
    : Date.now() - num('active_lookback_days') * 86400e3;
  const forks = bool('include_forks') ? ' fork:true' : '';
  const newMin = num('new_min_stars');
  const activeMin = num('active_min_stars');
  return [
    { source: 'new', q: `${kw.query} created:>=${isoNoMs(sinceNew)}${newMin ? ` stars:>=${newMin}` : ''}${forks}` },
    { source: 'active', q: `${kw.query} pushed:>=${isoNoMs(sinceActive)} stars:>=${activeMin} archived:false${forks}` },
  ];
}

const upsertNew = db.prepare(`
  INSERT INTO repos(id, full_name, owner, name, html_url, description, homepage, language, topics, license, stars, forks,
    open_issues, archived, is_fork, avatar_url, gh_created_at, gh_pushed_at, status, source, matched_keywords, first_seen_at)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'inbox', ?, ?, ?)`);

function upsertFromSearch(item, kwId, source) {
  const existing = db.prepare('SELECT id, status, matched_keywords FROM repos WHERE id = ?').get(item.id);
  const topics = JSON.stringify(item.topics || []);
  if (!existing) {
    upsertNew.run(item.id, item.full_name, item.owner.login, item.name, item.html_url, item.description, item.homepage || null,
      item.language, topics, item.license?.spdx_id || null, item.stargazers_count, item.forks_count, item.open_issues_count,
      item.archived ? 1 : 0, item.fork ? 1 : 0, item.owner.avatar_url, item.created_at, item.pushed_at, source,
      JSON.stringify([kwId]), nowIso());
    snapshotStars(item.id, item.stargazers_count);
    return true;
  }
  const kws = new Set(JSON.parse(existing.matched_keywords || '[]'));
  kws.add(kwId);
  const descSql = existing.status === 'tracked' ? '' : ', description = ?';
  const args = [item.full_name, item.stargazers_count, item.forks_count, item.open_issues_count, item.language, topics,
    item.pushed_at, item.archived ? 1 : 0, item.owner.avatar_url, JSON.stringify([...kws])];
  if (descSql) args.push(item.description);
  db.prepare(`UPDATE repos SET full_name = ?, stars = ?, forks = ?, open_issues = ?, language = ?, topics = ?, gh_pushed_at = ?,
    archived = ?, avatar_url = ?, matched_keywords = ?${descSql} WHERE id = ?`).run(...args, item.id);
  snapshotStars(item.id, item.stargazers_count);
  return false;
}

async function discover(result) {
  const keywords = db.prepare('SELECT * FROM keywords WHERE enabled = 1 ORDER BY id').all();
  const blocked = new Set(blockedOwners());
  const maxPages = Math.max(1, Math.min(10, num('max_pages') || 2));
  const newIds = [];
  log(`Discovery: ${keywords.length} keywords${hasToken() ? '' : ' (no token, searching slowly)'}`);

  for (const kw of keywords) {
    const kwStart = nowIso();
    const counts = { new: 0, active: 0 };
    try {
      for (const { source, q } of buildQueries(kw)) {
        for (let page = 1; page <= maxPages; page++) {
          const res = await searchRepos(q, { page });
          const items = res.items || [];
          tx(() => {
            for (const item of items) {
              if (blocked.has(item.owner.login.toLowerCase())) continue;
              if (upsertFromSearch(item, kw.id, source)) { newIds.push(item.id); counts[source]++; }
            }
          });
          if (items.length < 100 || page * 100 >= Math.min(res.total_count, 1000)) break;
        }
      }
      db.prepare('UPDATE keywords SET last_run_at = ?, last_new_count = ?, last_active_count = ?, total_found = total_found + ? WHERE id = ?')
        .run(kwStart, counts.new, counts.active, counts.new + counts.active, kw.id);
      if (counts.new + counts.active) log(`  "${kw.query}": +${counts.new} new, +${counts.active} active`);
    } catch (e) {
      log(`  "${kw.query}" failed: ${e.message}`);
    }
  }
  result.discovered = newIds.length;
  return newIds.map(getRepo).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Update checks (tracked repos) via batched GraphQL
// ---------------------------------------------------------------------------
function repoSelection(alias, repo) {
  const [owner, name] = repo.full_name.split('/');
  const since = repo.head_committed_at || repo.last_checked_at || nowIso();
  const readme = (a, p) => `${a}: object(expression: ${JSON.stringify(`HEAD:${p}`)}) { ... on Blob { oid } }`;
  return `${alias}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
    databaseId nameWithOwner url description homepageUrl stargazerCount forkCount isArchived isFork pushedAt createdAt
    primaryLanguage { name } licenseInfo { spdxId } owner { login avatarUrl }
    repositoryTopics(first: 20) { nodes { topic { name } } }
    issues(states: OPEN) { totalCount }
    releases(first: 1, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { tagName name publishedAt url isPrerelease isDraft } }
    refs(refPrefix: "refs/tags/", first: 1, orderBy: {field: TAG_COMMIT_DATE, direction: DESC}) { nodes { name } }
    defaultBranchRef { name target { ... on Commit { oid committedDate messageHeadline history(first: 1, since: ${JSON.stringify(since)}) { totalCount } } } }
    ${readme('rm1', 'README.md')} ${readme('rm2', 'readme.md')} ${readme('rm3', 'README')} ${readme('rm4', 'README.rst')} ${readme('rm5', 'Readme.md')}
  }`;
}

export async function checkRepos(repos, result = { checked: 0, events: 0 }) {
  const BATCH = 20;
  const newReleases = [];
  for (let i = 0; i < repos.length; i += BATCH) {
    const batch = repos.slice(i, i + BATCH);
    const query = `query { ${batch.map((r, j) => repoSelection(`r${j}`, r)).join('\n')} rateLimit { remaining limit resetAt } }`;
    let json;
    try {
      json = await graphql(query);
    } catch (e) {
      log(`GraphQL batch failed: ${e.message}`);
      continue;
    }
    tx(() => {
      batch.forEach((repo, j) => {
        const node = json.data?.[`r${j}`];
        const applied = applyCheck(repo, node);
        result.events += applied.events;
        if (applied.newRelease) newReleases.push(applied.newRelease);
        result.checked++;
      });
    });
  }
  // Tiered auto-update for releases of entries already listed in handhelds.wtf
  for (const rel of newReleases) {
    const updated = await autoUpdateExistingRelease(rel.fullName, rel.tag, rel.publishedAt).catch(() => null);
    if (updated) {
      log(`Auto-updated handhelds.wtf ${updated.table}/${updated.name} → ${updated.version}`);
    }
  }
  return result;
}

async function checkTracked(result) {
  const tracked = db.prepare("SELECT * FROM repos WHERE status = 'tracked' ORDER BY last_checked_at ASC NULLS FIRST").all();
  if (!tracked.length) return;
  log(`Checking ${tracked.length} tracked repos for updates`);
  await checkRepos(tracked, result);
}

function applyCheck(repo, n) {
  const now = nowIso();
  if (!n) {
    const missing = (repo.missing_count || 0) + 1;
    db.prepare('UPDATE repos SET missing_count = ?, last_checked_at = ? WHERE id = ?').run(missing, now, repo.id);
    if (missing === 3) {
      addEvent(repo.id, 'missing', `${repo.full_name} is gone`, { body: 'Deleted, made private or renamed beyond redirect.', url: repo.html_url });
      return { events: 1, newRelease: null };
    }
    return { events: 0, newRelease: null };
  }

  const release = n.releases?.nodes?.find((r) => !r.isDraft) || null;
  const tag = n.refs?.nodes?.[0]?.name || null;
  const head = n.defaultBranchRef?.target || null;
  const readmeOid = n.rm1?.oid || n.rm2?.oid || n.rm3?.oid || n.rm4?.oid || n.rm5?.oid || null;
  const hasBaseline = !!repo.baseline_at;
  let events = 0;
  let newRelease = null;
  const ev = (type, title, opts) => { addEvent(repo.id, type, title, opts); events++; };

  if (hasBaseline) {
    if (release && release.tagName !== repo.latest_release_tag) {
      ev('release', `${n.nameWithOwner} ${release.tagName}${release.isPrerelease ? ' (pre-release)' : ''}`, {
        body: release.name && release.name !== release.tagName ? release.name : null,
        url: release.url,
        data: { tag: release.tagName, prerelease: release.isPrerelease, published_at: release.publishedAt, previous: repo.latest_release_tag },
      });
      if (!release.isPrerelease) {
        newRelease = { fullName: n.nameWithOwner, tag: release.tagName, publishedAt: release.publishedAt };
      }
    }
    if (tag && tag !== repo.latest_tag && tag !== release?.tagName) {
      ev('tag', `${n.nameWithOwner} tagged ${tag}`, { url: `${n.url}/releases/tag/${encodeURIComponent(tag)}`, data: { tag, previous: repo.latest_tag } });
    }
    if (head && repo.head_oid && head.oid !== repo.head_oid) {
      events += recordPush(repo, n, head);
    }
    if (readmeOid && repo.readme_oid && readmeOid !== repo.readme_oid) {
      ev('readme', `${n.nameWithOwner} README updated`, { url: `${n.url}/commits/HEAD`, data: { from: repo.readme_oid, to: readmeOid } });
    }
    if ((n.description || '') !== (repo.description || '')) {
      ev('description', `${n.nameWithOwner} changed its description`, {
        body: n.description || '(removed)', url: n.url, data: { from: repo.description, to: n.description },
      });
    }
    if (n.isArchived && !repo.archived) {
      ev('archived', `${n.nameWithOwner} was archived`, { url: n.url });
    }
  }

  db.prepare(`UPDATE repos SET full_name = ?, owner = ?, name = ?, html_url = ?, description = ?, homepage = ?, language = ?, topics = ?,
      license = ?, stars = ?, forks = ?, open_issues = ?, archived = ?, avatar_url = ?, gh_pushed_at = ?,
      latest_release_tag = ?, latest_release_at = ?, latest_tag = ?, head_oid = ?, head_committed_at = ?, readme_oid = ?,
      missing_count = 0, last_checked_at = ?, baseline_at = COALESCE(baseline_at, ?) WHERE id = ?`)
    .run(n.nameWithOwner, n.owner.login, n.nameWithOwner.split('/')[1], n.url, n.description, n.homepageUrl || null,
      n.primaryLanguage?.name || null, JSON.stringify((n.repositoryTopics?.nodes || []).map((t) => t.topic.name)),
      n.licenseInfo?.spdxId || null, n.stargazerCount, n.forkCount, n.issues?.totalCount ?? 0, n.isArchived ? 1 : 0,
      n.owner.avatarUrl, n.pushedAt, release?.tagName ?? repo.latest_release_tag, release?.publishedAt ?? repo.latest_release_at,
      tag ?? repo.latest_tag, head?.oid ?? repo.head_oid, head?.committedDate ?? repo.head_committed_at, readmeOid ?? repo.readme_oid,
      now, now, repo.id);
  snapshotStars(repo.id, n.stargazerCount);
  return { events, newRelease };
}

function recordPush(repo, n, head) {
  const commits = Math.max(1, head.history?.totalCount || 1);
  const windowStart = new Date(Date.now() - num('push_merge_hours') * 3600e3).toISOString();
  const open = db.prepare("SELECT * FROM events WHERE repo_id = ? AND type = 'push' AND seen = 0 AND created_at >= ? ORDER BY id DESC LIMIT 1")
    .get(repo.id, windowStart);
  const branch = n.defaultBranchRef?.name || 'default branch';
  if (open) {
    const data = JSON.parse(open.data || '{}');
    const total = (data.commits || 0) + commits;
    db.prepare('UPDATE events SET title = ?, body = ?, url = ?, data = ?, updated_at = ? WHERE id = ?').run(
      `${n.nameWithOwner}: ${total} new commit${total === 1 ? '' : 's'} on ${branch}`, head.messageHeadline,
      `${n.url}/compare/${data.from}...${head.oid}`, JSON.stringify({ ...data, commits: total, to: head.oid }), nowIso(), open.id);
    return 0;
  }
  addEvent(repo.id, 'push', `${n.nameWithOwner}: ${commits} new commit${commits === 1 ? '' : 's'} on ${branch}`, {
    body: head.messageHeadline, url: `${n.url}/compare/${repo.head_oid}...${head.oid}`,
    data: { commits, from: repo.head_oid, to: head.oid },
  });
  return 1;
}

// ---------------------------------------------------------------------------
// Stars
// ---------------------------------------------------------------------------
function snapshotStars(repoId, stars) {
  db.prepare('INSERT INTO star_snapshots(repo_id, day, stars) VALUES(?,?,?) ON CONFLICT(repo_id, day) DO UPDATE SET stars = excluded.stars')
    .run(repoId, today(), stars);
}

function detectStarSpikes() {
  const days = num('star_window_days') || 7;
  const min = num('star_spike_min') || 25;
  const pct = num('star_spike_pct');
  const sinceDay = new Date(Date.now() - days * 86400e3).toISOString().slice(0, 10);
  const sinceIso = new Date(Date.now() - days * 86400e3).toISOString();
  const rows = db.prepare(`
    SELECT r.id, r.full_name, r.html_url, r.stars,
      (SELECT s.stars FROM star_snapshots s WHERE s.repo_id = r.id AND s.day >= ? AND s.day < ? ORDER BY s.day ASC LIMIT 1) AS base
    FROM repos r WHERE r.status != 'dismissed'`).all(sinceDay, today());
  let n = 0;
  const signals = [];
  tx(() => {
    for (const r of rows) {
      if (r.base == null) continue;
      const gain = r.stars - r.base;
      if (gain < min) continue;
      if (r.base > 0 && pct && (gain * 100) / r.base < pct) continue;
      const recent = db.prepare("SELECT 1 FROM events WHERE repo_id = ? AND type = 'stars' AND created_at >= ?").get(r.id, sinceIso);
      if (recent) continue;
      addEvent(r.id, 'stars', `${r.full_name} gained ${gain} stars in ${days} days`, {
        body: `${r.base} → ${r.stars}`, url: `${r.html_url}/stargazers`, data: { from: r.base, to: r.stars, days },
      });
      const fullRepo = getRepo(r.id);
      if (fullRepo) signals.push(repoToSignal(fullRepo, { reason: 'star_spike', starGain: gain }));
      n++;
    }
  });
  if (n) log(`Star spikes: ${n}`);
  return { count: n, signals };
}

onStatusChange(async (repo) => {
  if (repo.status === 'tracked' && !repo.baseline_at && hasToken()) {
    await checkRepos([db.prepare('SELECT * FROM repos WHERE id = ?').get(repo.id)]);
  }
});

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------
export function startScheduler() {
  const tick = () => {
    if (running) return;
    const { next_run_at, last_run } = runInfo();
    if (!last_run || Date.now() >= Date.parse(next_run_at)) runCycle('schedule');
  };
  setTimeout(tick, 15_000);
  setInterval(tick, 60_000);
}
