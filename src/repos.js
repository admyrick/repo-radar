// Repo and event queries shared by the API, the poller and the Discord bot.
import { db, nowIso, getSetting, setSetting } from './db.js';

export const STATUSES = ['inbox', 'tracked', 'dismissed'];
const hooks = { statusChange: [] };
export const onStatusChange = (fn) => hooks.statusChange.push(fn);

const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

export function hydrate(r) {
  if (!r) return r;
  return {
    ...r,
    topics: parse(r.topics, []),
    matched_keywords: parse(r.matched_keywords, []),
    archived: !!r.archived,
    is_fork: !!r.is_fork,
  };
}

export const getRepo = (id) => hydrate(db.prepare('SELECT * FROM repos WHERE id = ?').get(id));

export function setStatus(id, status, by = 'dashboard') {
  if (!STATUSES.includes(status)) throw new Error(`Bad status: ${status}`);
  const before = getRepo(id);
  if (!before) throw new Error('Repo not found');
  if (before.status === status) return before;
  db.prepare('UPDATE repos SET status = ?, status_changed_at = ? WHERE id = ?').run(status, nowIso(), id);
  const after = getRepo(id);
  for (const fn of hooks.statusChange) {
    Promise.resolve().then(() => fn(after, before.status, by)).catch((e) => console.error('[hook]', e.message));
  }
  return after;
}

export function setNotes(id, notes) {
  db.prepare('UPDATE repos SET notes = ? WHERE id = ?').run(String(notes ?? '').slice(0, 10_000), id);
  return getRepo(id);
}

export function blockedOwners() {
  return getSetting('blocked_owners').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}
export function blockOwner(owner) {
  const list = new Set(blockedOwners());
  list.add(owner.toLowerCase());
  setSetting('blocked_owners', [...list].join(','));
  // Dismiss everything already in the inbox from that owner.
  const ids = db.prepare("SELECT id FROM repos WHERE lower(owner) = ? AND status = 'inbox'").all(owner.toLowerCase());
  for (const { id } of ids) setStatus(id, 'dismissed', 'block');
  return ids.length;
}

/** Star gain over the configured window, from daily snapshots. */
export function starDelta(repoId, days) {
  const since = new Date(Date.now() - days * 86400e3).toISOString().slice(0, 10);
  const row = db.prepare('SELECT stars FROM star_snapshots WHERE repo_id = ? AND day >= ? ORDER BY day ASC LIMIT 1').get(repoId, since);
  const cur = db.prepare('SELECT stars FROM repos WHERE id = ?').get(repoId);
  if (!row || !cur) return 0;
  return cur.stars - row.stars;
}

const SORTS = {
  newest: 'r.first_seen_at DESC',
  created: 'r.gh_created_at DESC',
  pushed: 'r.gh_pushed_at DESC',
  stars: 'r.stars DESC',
  trending: 'star_delta DESC, r.stars DESC',
  activity: 'last_event_at DESC NULLS LAST, r.gh_pushed_at DESC',
  name: 'r.full_name COLLATE NOCASE ASC',
};

export function listRepos({ status = 'inbox', q, keyword, language, source, minStars, sort = 'newest', limit = 100, offset = 0 } = {}) {
  const where = [];
  const args = [];
  if (status && status !== 'all') { where.push('r.status = ?'); args.push(status); }
  if (q) {
    where.push("(r.full_name LIKE ? OR r.description LIKE ? OR r.topics LIKE ? OR r.notes LIKE ?)");
    const like = `%${q}%`;
    args.push(like, like, like, like);
  }
  if (keyword) { where.push('EXISTS (SELECT 1 FROM json_each(r.matched_keywords) WHERE value = ?)'); args.push(Number(keyword)); }
  if (language) { where.push('r.language = ?'); args.push(language); }
  if (source) { where.push('r.source = ?'); args.push(source); }
  if (minStars) { where.push('r.stars >= ?'); args.push(Number(minStars)); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const windowDays = Number(getSetting('star_window_days')) || 7;
  const sinceDay = new Date(Date.now() - windowDays * 86400e3).toISOString().slice(0, 10);

  const sql = `
    SELECT r.*,
      r.stars - COALESCE((SELECT s.stars FROM star_snapshots s WHERE s.repo_id = r.id AND s.day >= ? ORDER BY s.day ASC LIMIT 1), r.stars) AS star_delta,
      (SELECT COUNT(*) FROM events e WHERE e.repo_id = r.id AND e.seen = 0) AS unseen_events,
      (SELECT MAX(e.created_at) FROM events e WHERE e.repo_id = r.id) AS last_event_at
    FROM repos r ${whereSql}
    ORDER BY ${SORTS[sort] || SORTS.newest}
    LIMIT ? OFFSET ?`;
  const rows = db.prepare(sql).all(sinceDay, ...args, Number(limit), Number(offset)).map(hydrate);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM repos r ${whereSql}`).get(...args).n;
  return { total, items: rows };
}

export function listEvents({ type, seen, repoId, status, limit = 150, offset = 0 } = {}) {
  const where = [];
  const args = [];
  if (type) { where.push('e.type = ?'); args.push(type); }
  if (seen === '0' || seen === 0 || seen === false) where.push('e.seen = 0');
  if (repoId) { where.push('e.repo_id = ?'); args.push(Number(repoId)); }
  if (status) { where.push('r.status = ?'); args.push(status); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const items = db.prepare(`
    SELECT e.*, r.full_name, r.avatar_url, r.status AS repo_status, r.stars, r.html_url AS repo_url
    FROM events e JOIN repos r ON r.id = e.repo_id ${whereSql}
    ORDER BY COALESCE(e.updated_at, e.created_at) DESC LIMIT ? OFFSET ?`).all(...args, Number(limit), Number(offset))
    .map((e) => ({ ...e, data: parse(e.data, {}), seen: !!e.seen }));
  const total = db.prepare(`SELECT COUNT(*) AS n FROM events e JOIN repos r ON r.id = e.repo_id ${whereSql}`).get(...args).n;
  return { total, items };
}

export function addEvent(repoId, type, title, { body = null, url = null, data = {} } = {}) {
  const r = db.prepare('INSERT INTO events(repo_id, type, title, body, url, data) VALUES(?,?,?,?,?,?)')
    .run(repoId, type, title, body, url, JSON.stringify(data));
  return Number(r.lastInsertRowid);
}

export function stats() {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM repos GROUP BY status').all()) counts[row.status] = row.n;
  const unseen = db.prepare("SELECT COUNT(*) AS n FROM events e JOIN repos r ON r.id = e.repo_id WHERE e.seen = 0 AND r.status != 'dismissed'").get().n;
  const keywords = db.prepare('SELECT COUNT(*) AS n, SUM(enabled) AS on_ FROM keywords').get();
  return { counts, unseen_events: unseen, keywords: { total: keywords.n, enabled: keywords.on_ || 0 } };
}
