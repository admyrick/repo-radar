// Cross-source 72-hour rolling clustering, signal ingestion, and cluster triage queries.
import { db, nowIso, tx } from './db.js';
import { normalizeUrl } from './adapters/utils.js';
import { scoreCluster } from './scorer.js';

export const CLUSTER_STATUSES = ['staged', 'published', 'claimed_story', 'backlog', 'watching', 'dismissed'];
const hooks = { change: [] };
export const onClusterChange = (fn) => hooks.change.push(fn);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'have', 'has', 'are', 'was', 'were',
  'not', 'but', 'out', 'now', 'new', 'just', 'how', 'why', 'what', 'when', 'into', 'about', 'over',
  'more', 'than', 'some', 'here', 'there', 'they', 'them', 'been', 'will', 'can', 'all', 'its', 'you',
  'reddit', 'github', 'com', 'www', 'http', 'https', 'update', 'release', 'version', 'discussion',
]);

const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

export function tokenize(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9+._-]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(words);
}

export function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter++;
  return inter / (setA.size + setB.size - inter);
}

function hydrateSignal(row) {
  if (!row) return row;
  return {
    ...row,
    extracted_links: parse(row.extracted_links_json, []),
    metrics: parse(row.metrics_json, {}),
  };
}

export function hydrateCluster(row) {
  if (!row) return row;
  return {
    ...row,
    source_types: parse(row.source_types_json, []),
    enriched_payload: parse(row.enriched_payload_json, {}),
    notified_catalog: !!row.notified_catalog,
    notified_story: !!row.notified_story,
  };
}

export function getCluster(id) {
  const row = db.prepare('SELECT * FROM clusters WHERE id = ?').get(Number(id));
  if (!row) return null;
  const signals = db.prepare('SELECT * FROM signals WHERE cluster_id = ? ORDER BY published_at DESC, id DESC')
    .all(row.id)
    .map(hydrateSignal);
  return { ...hydrateCluster(row), signals };
}

/** Find an existing cluster matching by GitHub repo, canonical URL, or 72h rolling title similarity. */
export function findMatchingCluster(signal, windowHours = 72) {
  if (signal.github_repo) {
    const byGh = db.prepare('SELECT * FROM clusters WHERE github_repo = ? ORDER BY id DESC LIMIT 1')
      .get(signal.github_repo.toLowerCase());
    if (byGh) return byGh;
  }

  const normUrl = normalizeUrl(signal.canonical_url);
  if (normUrl) {
    const byUrl = db.prepare('SELECT * FROM clusters WHERE canonical_url = ? ORDER BY id DESC LIMIT 1')
      .get(normUrl);
    if (byUrl) return byUrl;
  }

  // Rolling 72-hour window title/topic clustering
  const cutoff = new Date(Date.now() - windowHours * 3600e3).toISOString();
  const recent = db.prepare('SELECT * FROM clusters WHERE last_seen_at >= ? ORDER BY last_seen_at DESC LIMIT 200')
    .all(cutoff);
  const sigTokens = tokenize(signal.title);
  if (sigTokens.size < 2) return null;

  let best = null;
  let bestSim = 0;
  for (const c of recent) {
    const cTokens = tokenize(c.title);
    const sim = jaccardSimilarity(sigTokens, cTokens);
    // Require strong token overlap so unrelated news never merges
    let overlap = 0;
    for (const t of sigTokens) if (cTokens.has(t)) overlap++;
    if (overlap >= 3 && sim >= 0.45 && sim > bestSim) {
      best = c;
      bestSim = sim;
    }
  }
  return best;
}

const insertSignalStmt = db.prepare(`
  INSERT OR IGNORE INTO signals(
    source_id, source_type, external_id, canonical_url, github_repo, title, body, author,
    url, extracted_links_json, metrics_json, published_at, fetched_at, cluster_id
  ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

/**
 * Ingest an array of normalized SignalItems:
 * 1. Deduplicate by (source_type, external_id)
 * 2. Merge into 72h cross-source clusters
 * 3. Score newly created or cross-source-enriched clusters
 * Returns { signals_inserted, touched_cluster_ids }
 */
export async function ingestSignals(signals, { scoreNow = true, log = () => {} } = {}) {
  const touched = new Set();
  let inserted = 0;
  const now = nowIso();

  tx(() => {
    for (const raw of signals) {
      if (!raw || !raw.external_id || !raw.canonical_url || !raw.title) continue;
      const exists = db.prepare('SELECT id FROM signals WHERE source_type = ? AND external_id = ?')
        .get(raw.source_type, raw.external_id);
      if (exists) continue;

      const normUrl = normalizeUrl(raw.canonical_url);
      const ghRepo = raw.github_repo ? String(raw.github_repo).toLowerCase() : null;
      let cluster = findMatchingCluster({ ...raw, canonical_url: normUrl, github_repo: ghRepo });

      if (!cluster) {
        const key = ghRepo ? `gh:${ghRepo}` : `url:${normUrl}`;
        const r = db.prepare(`
          INSERT OR IGNORE INTO clusters(
            cluster_key, canonical_url, github_repo, title, summary, source_types_json,
            signal_count, first_seen_at, last_seen_at
          ) VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(
          key,
          normUrl,
          ghRepo,
          String(raw.title).slice(0, 220),
          String(raw.body || '').slice(0, 400) || null,
          JSON.stringify([raw.source_type]),
          now,
          now,
        );
        if (r.changes > 0) {
          cluster = db.prepare('SELECT * FROM clusters WHERE id = ?').get(Number(r.lastInsertRowid));
        } else {
          cluster = db.prepare('SELECT * FROM clusters WHERE cluster_key = ?').get(key);
        }
      } else {
        const types = new Set(parse(cluster.source_types_json, []));
        types.add(raw.source_type);
        const mergedGh = cluster.github_repo || ghRepo;
        const mergedUrl = mergedGh ? `https://github.com/${mergedGh}` : cluster.canonical_url;
        db.prepare(`
          UPDATE clusters
          SET signal_count = signal_count + 1,
              source_types_json = ?,
              github_repo = ?,
              canonical_url = ?,
              last_seen_at = ?
          WHERE id = ?
        `).run(JSON.stringify([...types]), mergedGh, mergedUrl, now, cluster.id);
      }

      const ins = insertSignalStmt.run(
        raw.source_id || null,
        raw.source_type,
        String(raw.external_id),
        normUrl,
        ghRepo,
        String(raw.title).slice(0, 260),
        String(raw.body || '').slice(0, 2000) || null,
        raw.author || null,
        raw.url || normUrl,
        JSON.stringify(raw.extracted_links || []),
        JSON.stringify({
          ...(raw.metrics || {}),
          ...(raw.verified_feed ? { verified_feed: true } : {}),
          ...(raw.hint_target_table ? { hint_target_table: raw.hint_target_table } : {}),
        }),
        raw.published_at || now,
        now,
        cluster.id,
      );
      if (ins.changes > 0) {
        inserted++;
        touched.add(cluster.id);
      }
    }
  });

  const scoredClusters = [];
  if (scoreNow && touched.size > 0) {
    for (const clusterId of touched) {
      const full = getCluster(clusterId);
      if (!full) continue;
      // Don't overwrite already-published or explicitly dismissed triage decisions
      if (full.status === 'dismissed' || full.status === 'published') continue;
      const sigsWithHints = full.signals.map((s) => ({
        ...s,
        verified_feed: !!s.metrics?.verified_feed,
        hint_target_table: s.metrics?.hint_target_table || null,
      }));
      const scored = await scoreCluster(full, sigsWithHints);
      db.prepare(`
        UPDATE clusters
        SET target_table = ?, catalog_score = ?, story_score = ?, scoring_method = ?,
            scoring_reason = ?, story_angle = ?, summary = COALESCE(?, summary),
            enriched_payload_json = ?, route = ?, priority = ?
        WHERE id = ?
      `).run(
        scored.target_table,
        scored.catalog_score,
        scored.story_score,
        scored.scoring_method,
        scored.scoring_reason,
        scored.story_angle,
        scored.summary || null,
        JSON.stringify(scored.enriched_payload || {}),
        scored.route,
        scored.priority,
        clusterId,
      );
      scoredClusters.push(getCluster(clusterId));
    }
    log(`Clustered ${inserted} new signals into ${touched.size} clusters.`);
  }

  return { signals_inserted: inserted, touched_cluster_ids: [...touched], clusters: scoredClusters };
}

export function setClusterStatus(id, status, by = 'dashboard', extra = {}) {
  if (!CLUSTER_STATUSES.includes(status)) throw new Error(`Bad cluster status: ${status}`);
  const before = getCluster(id);
  if (!before) throw new Error('Cluster not found');
  const now = nowIso();
  db.prepare(`
    UPDATE clusters
    SET status = ?, status_changed_at = ?,
        wtf_candidate_id = COALESCE(?, wtf_candidate_id),
        wtf_promoted_id = COALESCE(?, wtf_promoted_id)
    WHERE id = ?
  `).run(status, now, extra.wtf_candidate_id || null, extra.wtf_promoted_id || null, Number(id));
  const after = getCluster(id);
  for (const fn of hooks.change) {
    Promise.resolve().then(() => fn(after, before.status, by)).catch((e) => console.error('[cluster-hook]', e.message));
  }
  return after;
}

export function setClusterNotes(id, notes) {
  db.prepare('UPDATE clusters SET notes = ? WHERE id = ?').run(String(notes ?? '').slice(0, 10_000), Number(id));
  return getCluster(id);
}

export function updateClusterMetadata(id, { target_table, title, summary, enriched_payload } = {}) {
  const cur = getCluster(id);
  if (!cur) throw new Error('Cluster not found');
  db.prepare(`
    UPDATE clusters
    SET target_table = COALESCE(?, target_table),
        title = COALESCE(?, title),
        summary = COALESCE(?, summary),
        enriched_payload_json = COALESCE(?, enriched_payload_json)
    WHERE id = ?
  `).run(
    target_table || null,
    title || null,
    summary !== undefined ? summary : null,
    enriched_payload ? JSON.stringify(enriched_payload) : null,
    Number(id),
  );
  return getCluster(id);
}

export function listClusters({
  view = 'all', // catalog | stories | all
  status,
  target_table,
  priority,
  q,
  sort = 'score',
  limit = 100,
  offset = 0,
} = {}) {
  const where = [];
  const args = [];

  if (view === 'catalog') {
    where.push("c.target_table != 'story_only'");
    where.push("(c.route IN ('catalog_draft', 'both') OR c.catalog_score >= 45)");
  } else if (view === 'stories') {
    where.push("(c.route IN ('story_pitch', 'both') OR c.story_score >= 50 OR c.status IN ('claimed_story', 'backlog'))");
  }

  if (status && status !== 'all') {
    where.push('c.status = ?');
    args.push(status);
  } else if (!status) {
    where.push("c.status != 'dismissed'");
  }

  if (target_table) { where.push('c.target_table = ?'); args.push(target_table); }
  if (priority) { where.push('c.priority = ?'); args.push(priority); }
  if (q) {
    const like = `%${q}%`;
    where.push('(c.title LIKE ? OR c.summary LIKE ? OR c.github_repo LIKE ? OR c.notes LIKE ?)');
    args.push(like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const orderSql = sort === 'newest'
    ? 'c.last_seen_at DESC'
    : sort === 'signals'
      ? 'c.signal_count DESC, c.last_seen_at DESC'
      : view === 'stories'
        ? 'c.story_score DESC, c.signal_count DESC, c.last_seen_at DESC'
        : 'c.catalog_score DESC, c.signal_count DESC, c.last_seen_at DESC';

  const items = db.prepare(`SELECT * FROM clusters c ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
    .all(...args, Number(limit), Number(offset))
    .map(hydrateCluster);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM clusters c ${whereSql}`).get(...args).n;
  return { total, items };
}

export function clusterStats() {
  const catalogStaged = db.prepare(`
    SELECT COUNT(*) AS n FROM clusters
    WHERE status = 'staged' AND target_table != 'story_only' AND (route IN ('catalog_draft', 'both') OR catalog_score >= 45)
  `).get().n;
  const storyStaged = db.prepare(`
    SELECT COUNT(*) AS n FROM clusters
    WHERE status IN ('staged', 'backlog') AND (route IN ('story_pitch', 'both') OR story_score >= 50)
  `).get().n;
  const claimedStories = db.prepare("SELECT COUNT(*) AS n FROM clusters WHERE status = 'claimed_story'").get().n;
  const publishedCatalog = db.prepare("SELECT COUNT(*) AS n FROM clusters WHERE status = 'published'").get().n;
  const sourcesEnabled = db.prepare('SELECT COUNT(*) AS n FROM sources WHERE enabled = 1').get().n;
  const sourcesTotal = db.prepare('SELECT COUNT(*) AS n FROM sources').get().n;
  const totalSignals = db.prepare('SELECT COUNT(*) AS n FROM signals').get().n;
  return {
    catalog_staged: catalogStaged,
    story_staged: storyStaged,
    claimed_stories: claimedStories,
    published_catalog: publishedCatalog,
    sources: { enabled: sourcesEnabled, total: sourcesTotal },
    total_signals: totalSignals,
  };
}
