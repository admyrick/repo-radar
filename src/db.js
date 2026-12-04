// SQLite storage via Node's built-in node:sqlite (no native build step needed).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { SEED_KEYWORDS } from './seed.js';

const DATA_DIR = process.env.DATA_DIR || '/data';
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'repo-radar.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS keywords (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  query TEXT NOT NULL UNIQUE,
  label TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_run_at TEXT,
  last_new_count INTEGER DEFAULT 0,
  last_active_count INTEGER DEFAULT 0,
  total_found INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY,               -- GitHub numeric repo id
  full_name TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  html_url TEXT NOT NULL,
  description TEXT,
  homepage TEXT,
  language TEXT,
  topics TEXT DEFAULT '[]',
  license TEXT,
  stars INTEGER DEFAULT 0,
  forks INTEGER DEFAULT 0,
  open_issues INTEGER DEFAULT 0,
  archived INTEGER DEFAULT 0,
  is_fork INTEGER DEFAULT 0,
  avatar_url TEXT,
  gh_created_at TEXT,
  gh_pushed_at TEXT,
  status TEXT NOT NULL DEFAULT 'inbox', -- inbox | tracked | dismissed
  source TEXT,                          -- new | active | manual
  notes TEXT DEFAULT '',
  matched_keywords TEXT DEFAULT '[]',   -- JSON array of keyword ids
  first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  status_changed_at TEXT,
  last_checked_at TEXT,
  baseline_at TEXT,
  latest_release_tag TEXT,
  latest_release_at TEXT,
  latest_tag TEXT,
  head_oid TEXT,
  head_committed_at TEXT,
  readme_oid TEXT,
  missing_count INTEGER DEFAULT 0,
  discord_message_id TEXT
);
CREATE INDEX IF NOT EXISTS repos_status ON repos(status);
CREATE INDEX IF NOT EXISTS repos_owner ON repos(owner);

CREATE TABLE IF NOT EXISTS star_snapshots (
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  stars INTEGER NOT NULL,
  PRIMARY KEY (repo_id, day)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  type TEXT NOT NULL,      -- release | tag | push | stars | readme | description | archived | missing
  title TEXT NOT NULL,
  body TEXT,
  url TEXT,
  data TEXT DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT,
  seen INTEGER NOT NULL DEFAULT 0,
  notified INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS events_repo ON events(repo_id, created_at);
CREATE INDEX IF NOT EXISTS events_seen ON events(seen);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT,             -- running | ok | error
  discovered INTEGER DEFAULT 0,
  events INTEGER DEFAULT 0,
  checked INTEGER DEFAULT 0,
  log TEXT DEFAULT '',
  error TEXT
);
`);

// ---------- settings ----------
export const DEFAULT_SETTINGS = {
  poll_interval_minutes: '180',
  new_lookback_days: '14',      // first run: repos created in the last N days
  active_lookback_days: '3',    // first run: repos pushed in the last N days
  active_min_stars: '5',        // "recently active" discovery ignores repos below this
  new_min_stars: '0',
  max_pages: '2',               // 100 results per page per query
  include_forks: 'false',
  blocked_owners: '',           // comma-separated
  push_merge_hours: '24',       // merge push events for the same repo within this window
  star_window_days: '7',
  star_spike_min: '25',         // absolute gain needed
  star_spike_pct: '20',         // and relative gain (%), whichever is reached with the min
  discord_digest_threshold: '8',
  discord_notify_events: 'release,tag,stars,readme,description,archived',
  discord_bot_token: '',
  discord_channel_id: '',
  discord_webhook_url: '',
  github_token: '',
  dashboard_url: '',
  seeded: 'false',
};
const SECRET_KEYS = new Set(['discord_bot_token', 'github_token', 'discord_webhook_url']);
const ENV_MAP = {
  github_token: 'GITHUB_TOKEN',
  discord_bot_token: 'DISCORD_BOT_TOKEN',
  discord_channel_id: 'DISCORD_CHANNEL_ID',
  discord_webhook_url: 'DISCORD_WEBHOOK_URL',
  dashboard_url: 'DASHBOARD_URL',
  poll_interval_minutes: 'POLL_INTERVAL_MINUTES',
};

const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setStmt = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

export function getSetting(key) {
  const row = getStmt.get(key);
  if (row && row.value !== '' && row.value != null) return row.value;
  const envKey = ENV_MAP[key];
  if (envKey && process.env[envKey]) return process.env[envKey];
  return DEFAULT_SETTINGS[key] ?? '';
}
export const num = (key) => Number(getSetting(key)) || 0;
export const bool = (key) => String(getSetting(key)).toLowerCase() === 'true';
export function setSetting(key, value) { setStmt.run(key, value == null ? '' : String(value)); }

export function allSettings({ masked = true } = {}) {
  const out = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (key === 'seeded') continue;
    const value = getSetting(key);
    if (SECRET_KEYS.has(key) && masked) {
      const fromEnv = !(getStmt.get(key)?.value) && ENV_MAP[key] && process.env[ENV_MAP[key]];
      out[key] = value ? { set: true, hint: '••••' + value.slice(-4), from_env: !!fromEnv } : { set: false };
    } else {
      out[key] = value;
    }
  }
  return out;
}
export const isSecret = (k) => SECRET_KEYS.has(k);

// ---------- helpers ----------
export const nowIso = () => new Date().toISOString();
export const today = () => new Date().toISOString().slice(0, 10);
export function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---------- seed starter keywords once ----------
if (getSetting('seeded') !== 'true') {
  const ins = db.prepare('INSERT OR IGNORE INTO keywords(query, label) VALUES(?, ?)');
  tx(() => { for (const [query, label] of SEED_KEYWORDS) ins.run(query, label); });
  setSetting('seeded', 'true');
}
