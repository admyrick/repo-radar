// Entry point: HTTP API + static dashboard, scheduler and Discord bot.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { db, allSettings, setSetting, isSecret, DEFAULT_SETTINGS, nowIso } from './db.js';
import { listRepos, listEvents, getRepo, setStatus, setNotes, stats, blockOwner, STATUSES } from './repos.js';
import { runCycle, runInfo, startScheduler, checkRepos } from './poller.js';
import { searchRepos, readmeHtml, getRepo as ghGetRepo, rate, rateLimitStatus, hasToken } from './github.js';
import { startDiscord, discordState, sendTest } from './discord.js';

const PORT = Number(process.env.PORT || 8642);
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const AUTH_USER = process.env.AUTH_USER || 'admin';
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || '';
const VERSION = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, '..', 'package.json'), 'utf8')).version;

// A run that was interrupted by a restart is left as "running": close it out.
db.prepare("UPDATE runs SET status = 'error', error = 'Interrupted by restart', finished_at = ? WHERE status = 'running'").run(nowIso());

// ---------------------------------------------------------------------------
// Tiny router
// ---------------------------------------------------------------------------
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
};

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) { size += c.length; if (size > 1e6) throw new HttpError(413, 'Body too large'); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON'); }
}

function send(res, status, body, type = 'application/json') {
  const payload = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(payload);
}

function checkAuth(req) {
  if (!AUTH_PASSWORD) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const [u, ...p] = Buffer.from(h.slice(6), 'base64').toString().split(':');
  const a = Buffer.from(`${u}:${p.join(':')}`);
  const b = Buffer.from(`${AUTH_USER}:${AUTH_PASSWORD}`);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) {
      // SPA fallback
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, html) => (e2 ? send(res, 404, 'Not found', 'text/plain') : send(res, 200, html, MIME['.html'])));
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  // The icon stays public so the ZimaOS tile can load it.
  if (url.pathname !== '/icon.svg' && url.pathname !== '/healthz' && !checkAuth(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Repo Radar"' });
    return res.end('Authentication required');
  }
  if (url.pathname === '/healthz') return send(res, 200, { ok: true });
  if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url.pathname);

  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = url.pathname.match(r.re);
    if (!m) continue;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    try {
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const out = await r.handler({ params, query: Object.fromEntries(url.searchParams), body, req });
      return send(res, 200, out ?? { ok: true });
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(`[api] ${req.method} ${url.pathname}:`, e);
      return send(res, e.status || 500, { error: e.message });
    }
  }
  send(res, 404, { error: 'Not found' });
});

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
route('GET', '/api/status', () => ({
  version: VERSION,
  ...stats(),
  run: runInfo(),
  github: { token: hasToken(), rate },
  discord: { ...discordState },
}));

route('GET', '/api/rate', () => rateLimitStatus());

route('GET', '/api/repos', ({ query }) => listRepos({
  status: query.status, q: query.q, keyword: query.keyword, language: query.language, source: query.source,
  minStars: query.min_stars, sort: query.sort, limit: Math.min(Number(query.limit) || 100, 500), offset: query.offset || 0,
}));

route('GET', '/api/repos/:id', ({ params }) => {
  const repo = getRepo(Number(params.id));
  if (!repo) throw new HttpError(404, 'Not found');
  const kw = repo.matched_keywords.length
    ? db.prepare(`SELECT id, query, label FROM keywords WHERE id IN (${repo.matched_keywords.map(() => '?').join(',')})`).all(...repo.matched_keywords)
    : [];
  const events = listEvents({ repoId: repo.id, limit: 50 }).items;
  const stars = db.prepare('SELECT day, stars FROM star_snapshots WHERE repo_id = ? ORDER BY day DESC LIMIT 60').all(repo.id).reverse();
  return { ...repo, keywords: kw, events, star_history: stars };
});

const readmeCache = new Map();
route('GET', '/api/repos/:id/readme', async ({ params }) => {
  const repo = getRepo(Number(params.id));
  if (!repo) throw new HttpError(404, 'Not found');
  const key = `${repo.full_name}@${repo.readme_oid || repo.gh_pushed_at}`;
  if (readmeCache.has(key)) return { html: readmeCache.get(key) };
  const html = await readmeHtml(repo.full_name);
  if (readmeCache.size > 200) readmeCache.delete(readmeCache.keys().next().value);
  readmeCache.set(key, html);
  return { html };
});

route('PATCH', '/api/repos/:id', ({ params, body }) => {
  const id = Number(params.id);
  let repo = getRepo(id);
  if (!repo) throw new HttpError(404, 'Not found');
  if (body.notes !== undefined) repo = setNotes(id, body.notes);
  if (body.status) repo = setStatus(id, body.status, 'dashboard');
  return repo;
});

route('POST', '/api/repos/bulk', ({ body }) => {
  const ids = (body.ids || []).map(Number).filter(Boolean);
  if (!STATUSES.includes(body.status)) throw new HttpError(400, 'Bad status');
  for (const id of ids) setStatus(id, body.status, 'dashboard');
  return { updated: ids.length };
});

route('POST', '/api/repos/add', async ({ body }) => {
  const m = String(body.full_name || '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '').match(/^([\w.-]+)\/([\w.-]+)/);
  if (!m) throw new HttpError(400, 'Use owner/name or a github.com URL');
  const item = await ghGetRepo(`${m[1]}/${m[2]}`);
  if (!item) throw new HttpError(404, 'Repo not found on GitHub');
  const exists = getRepo(item.id);
  if (!exists) {
    db.prepare(`INSERT INTO repos(id, full_name, owner, name, html_url, description, homepage, language, topics, license, stars, forks,
      open_issues, archived, is_fork, avatar_url, gh_created_at, gh_pushed_at, status, source, first_seen_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'inbox', 'manual', ?)`).run(
      item.id, item.full_name, item.owner.login, item.name, item.html_url, item.description, item.homepage || null, item.language,
      JSON.stringify(item.topics || []), item.license?.spdx_id || null, item.stargazers_count, item.forks_count, item.open_issues_count,
      item.archived ? 1 : 0, item.fork ? 1 : 0, item.owner.avatar_url, item.created_at, item.pushed_at, nowIso());
  }
  return setStatus(item.id, 'tracked', 'dashboard');
});

route('POST', '/api/repos/:id/check', async ({ params }) => {
  if (!hasToken()) throw new HttpError(400, 'Update checks need a GitHub token');
  const row = db.prepare('SELECT * FROM repos WHERE id = ?').get(Number(params.id));
  if (!row) throw new HttpError(404, 'Not found');
  const r = await checkRepos([row]);
  return { ...r, repo: getRepo(row.id) };
});

route('POST', '/api/owners/block', ({ body }) => {
  if (!body.owner) throw new HttpError(400, 'owner required');
  return { dismissed: blockOwner(String(body.owner)) };
});

route('GET', '/api/events', ({ query }) => listEvents({
  type: query.type, seen: query.seen, repoId: query.repo, status: query.status,
  limit: Math.min(Number(query.limit) || 150, 500), offset: query.offset || 0,
}));

route('POST', '/api/events/seen', ({ body }) => {
  if (body.all) {
    const r = db.prepare('UPDATE events SET seen = 1 WHERE seen = 0').run();
    return { updated: Number(r.changes) };
  }
  if (body.repo_id) {
    const r = db.prepare('UPDATE events SET seen = 1 WHERE seen = 0 AND repo_id = ?').run(Number(body.repo_id));
    return { updated: Number(r.changes) };
  }
  const ids = (body.ids || []).map(Number).filter(Boolean);
  const stmt = db.prepare('UPDATE events SET seen = ? WHERE id = ?');
  for (const id of ids) stmt.run(body.seen === false ? 0 : 1, id);
  return { updated: ids.length };
});

route('GET', '/api/languages', () => db.prepare(
  "SELECT language, COUNT(*) AS n FROM repos WHERE language IS NOT NULL AND status != 'dismissed' GROUP BY language ORDER BY n DESC").all());

// Keywords
route('GET', '/api/keywords', () => db.prepare(`
  SELECT k.*, (SELECT COUNT(*) FROM repos r, json_each(r.matched_keywords) j WHERE j.value = k.id AND r.status = 'inbox') AS inbox_count,
    (SELECT COUNT(*) FROM repos r, json_each(r.matched_keywords) j WHERE j.value = k.id AND r.status = 'tracked') AS tracked_count
  FROM keywords k ORDER BY k.label, k.id`).all());

const cleanQuery = (q) => String(q || '').trim().replace(/\s+/g, ' ');
route('POST', '/api/keywords', ({ body }) => {
  const queries = (Array.isArray(body.queries) ? body.queries : [body.query]).map(cleanQuery).filter(Boolean);
  if (!queries.length) throw new HttpError(400, 'query required');
  const ins = db.prepare('INSERT OR IGNORE INTO keywords(query, label) VALUES(?, ?)');
  let added = 0;
  for (const q of queries) added += Number(ins.run(q, body.label || null).changes);
  return { added };
});

route('PATCH', '/api/keywords/:id', ({ params, body }) => {
  const id = Number(params.id);
  const k = db.prepare('SELECT * FROM keywords WHERE id = ?').get(id);
  if (!k) throw new HttpError(404, 'Not found');
  const query = body.query !== undefined ? cleanQuery(body.query) : k.query;
  if (!query) throw new HttpError(400, 'query required');
  // A changed query gets a fresh lookback window on the next run.
  const resetRun = query !== k.query;
  db.prepare('UPDATE keywords SET query = ?, label = ?, enabled = ?, last_run_at = CASE WHEN ? THEN NULL ELSE last_run_at END WHERE id = ?')
    .run(query, body.label !== undefined ? body.label || null : k.label, body.enabled !== undefined ? (body.enabled ? 1 : 0) : k.enabled, resetRun ? 1 : 0, id);
  return db.prepare('SELECT * FROM keywords WHERE id = ?').get(id);
});

route('DELETE', '/api/keywords/:id', ({ params }) => {
  db.prepare('DELETE FROM keywords WHERE id = ?').run(Number(params.id));
  return { ok: true };
});

route('POST', '/api/keywords/preview', async ({ body }) => {
  const q = cleanQuery(body.query);
  if (!q) throw new HttpError(400, 'query required');
  const since = new Date(Date.now() - 30 * 86400e3).toISOString().slice(0, 10);
  const res = await searchRepos(`${q} pushed:>=${since}`, { perPage: 5, sort: 'stars' });
  return {
    total_recently_active: res.total_count,
    sample: res.items.map((i) => ({ full_name: i.full_name, stars: i.stargazers_count, description: i.description, html_url: i.html_url })),
  };
});

// Settings
route('GET', '/api/settings', () => allSettings());
route('PUT', '/api/settings', async ({ body }) => {
  let discordChanged = false;
  for (const [k, v] of Object.entries(body)) {
    if (!(k in DEFAULT_SETTINGS) || k === 'seeded') continue;
    if (isSecret(k) && (v === undefined || v === null || (typeof v === 'object'))) continue; // untouched secret
    setSetting(k, typeof v === 'string' ? v.trim() : v);
    if (k.startsWith('discord_bot_token') || k === 'discord_channel_id' || k === 'discord_webhook_url') discordChanged = true;
  }
  if (discordChanged) await startDiscord();
  return allSettings();
});

route('POST', '/api/discord/test', async () => { await sendTest(); return { ok: true }; });

// Runs
route('POST', '/api/run', () => { runCycle('manual'); return runInfo(); });
route('GET', '/api/runs', () => db.prepare('SELECT id, trigger, started_at, finished_at, status, discovered, events, checked, error FROM runs ORDER BY id DESC LIMIT 30').all());
route('GET', '/api/runs/:id', ({ params }) => db.prepare('SELECT * FROM runs WHERE id = ?').get(Number(params.id)) || {});

// Export (backup of review state)
route('GET', '/api/export', () => ({
  exported_at: nowIso(),
  keywords: db.prepare('SELECT query, label, enabled FROM keywords').all(),
  tracked: db.prepare("SELECT full_name, notes FROM repos WHERE status = 'tracked'").all(),
  dismissed: db.prepare("SELECT full_name FROM repos WHERE status = 'dismissed'").all().map((r) => r.full_name),
}));

// ---------------------------------------------------------------------------
server.listen(PORT, () => {
  console.log(`[repo-radar] v${VERSION} listening on :${PORT}${AUTH_PASSWORD ? ' (basic auth on)' : ''}`);
  if (!hasToken()) console.warn('[repo-radar] No GITHUB_TOKEN: search runs slowly and tracked-repo update checks are off.');
});
startDiscord();
if (process.env.DISABLE_SCHEDULER !== '1') startScheduler();

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { server.close(); db.close(); process.exit(0); });
}
