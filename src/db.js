// SQLite storage via Node's built-in node:sqlite (no native build step needed).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { SEED_KEYWORDS, SEED_SOURCES } from './seed.js';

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

-- ============================================================================
-- Phase 2 Hub Tables: Pluggable Sources, Normalized Signals, Cross-Source Clusters & QA Alerts
-- ============================================================================
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,               -- github_catalog | reddit | rss | bluesky | mastodon | x | discord_channel
  name TEXT NOT NULL UNIQUE,
  config_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_run_at TEXT,
  last_item_count INTEGER DEFAULT 0,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS sources_type_enabled ON sources(type, enabled);

CREATE TABLE IF NOT EXISTS clusters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cluster_key TEXT NOT NULL UNIQUE,
  canonical_url TEXT NOT NULL,
  github_repo TEXT,
  title TEXT NOT NULL,
  summary TEXT,
  target_table TEXT NOT NULL DEFAULT 'story_only',
  catalog_score INTEGER DEFAULT 0,
  story_score INTEGER DEFAULT 0,
  scoring_method TEXT DEFAULT 'heuristic', -- gemini | openai_compatible | anthropic | heuristic
  scoring_reason TEXT,
  story_angle TEXT,
  enriched_payload_json TEXT NOT NULL DEFAULT '{}',
  signal_count INTEGER NOT NULL DEFAULT 1,
  source_types_json TEXT NOT NULL DEFAULT '[]',
  route TEXT NOT NULL DEFAULT 'none',      -- catalog_draft | story_pitch | both | watch | none
  priority TEXT NOT NULL DEFAULT 'low',    -- high | medium | low
  status TEXT NOT NULL DEFAULT 'staged',   -- staged | published | claimed_story | backlog | watching | dismissed
  notes TEXT DEFAULT '',
  wtf_candidate_id TEXT,
  wtf_promoted_id TEXT,
  discord_catalog_msg_id TEXT,
  discord_story_msg_id TEXT,
  notified_catalog INTEGER NOT NULL DEFAULT 0,
  notified_story INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  status_changed_at TEXT
);
CREATE INDEX IF NOT EXISTS clusters_status_seen ON clusters(status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS clusters_route_scores ON clusters(route, catalog_score DESC, story_score DESC);
CREATE INDEX IF NOT EXISTS clusters_github_repo ON clusters(github_repo);

CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
  source_type TEXT NOT NULL,
  external_id TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  github_repo TEXT,
  title TEXT NOT NULL,
  body TEXT,
  author TEXT,
  url TEXT NOT NULL,
  extracted_links_json TEXT NOT NULL DEFAULT '[]',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  published_at TEXT,
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  cluster_id INTEGER REFERENCES clusters(id) ON DELETE SET NULL,
  UNIQUE(source_type, external_id)
);
CREATE INDEX IF NOT EXISTS signals_cluster ON signals(cluster_id);
CREATE INDEX IF NOT EXISTS signals_fetched ON signals(fetched_at DESC);
CREATE INDEX IF NOT EXISTS signals_github_repo ON signals(github_repo);

CREATE TABLE IF NOT EXISTS qa_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_site TEXT NOT NULL,        -- handhelds.wtf | handheld.deals | repo-radar
  severity TEXT NOT NULL DEFAULT 'warning',
  title TEXT NOT NULL,
  detail TEXT,
  url TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  notified INTEGER NOT NULL DEFAULT 0,
  discord_message_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS qa_alerts_created ON qa_alerts(created_at DESC);
`);

// Add signals_fetched/clusters_updated columns to runs if upgrading from v1.0
const runCols = new Set(db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name));
if (!runCols.has('signals_ingested')) db.exec('ALTER TABLE runs ADD COLUMN signals_ingested INTEGER DEFAULT 0');
if (!runCols.has('clusters_updated')) db.exec('ALTER TABLE runs ADD COLUMN clusters_updated INTEGER DEFAULT 0');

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
  discord_channel_id: '',       // #repo-watch (and fallback channel)
  discord_catalog_channel_id: '', // #catalog-drafts
  discord_story_channel_id: '',   // #story-pitches
  discord_qa_channel_id: '',      // #qa-alerts
  discord_ingest_channel_ids: '', // comma-separated public announcement channel IDs to watch
  discord_webhook_url: '',
  discord_high_score_threshold: '78', // >= immediate alert; medium rolls into daily digest
  discord_medium_score_threshold: '55',
  discord_digest_hour: '9',
  last_digest_date: '',
  github_token: '',
  dashboard_url: '',
  // LLM Dual-Axis Scorer (provider-agnostic, Gemini Flash default)
  llm_provider: 'gemini',       // gemini | openai_compatible | anthropic | heuristic_only
  llm_api_key: '',
  llm_model: 'gemini-2.5-flash',
  llm_base_url: '',
  // handhelds.wtf Supabase Staging & Auto-Publish
  wtf_supabase_url: '',
  wtf_supabase_service_key: '',
  wtf_admin_url: 'https://handhelds.wtf/admin',
  wtf_auto_stage_min_score: '55',
  wtf_auto_publish_verified_feeds: 'true',
  // Bluesky Adapter (optional free App Password for keyword search; author feeds work keyless)
  bsky_identifier: '',
  bsky_app_password: '',
  bsky_pds_url: 'https://bsky.social',
  // X / Twitter Adapter (optional API v2 or RSS bridge)
  x_bearer_token: '',
  x_rss_bridge_url: '',
  // Internal seed markers
  seeded: 'false',
  sources_seeded: 'false',
};

const SECRET_KEYS = new Set([
  'discord_bot_token',
  'github_token',
  'discord_webhook_url',
  'llm_api_key',
  'wtf_supabase_service_key',
  'bsky_app_password',
  'x_bearer_token',
]);

const ENV_MAP = {
  github_token: 'GITHUB_TOKEN',
  discord_bot_token: 'DISCORD_BOT_TOKEN',
  discord_channel_id: 'DISCORD_CHANNEL_ID',
  discord_catalog_channel_id: 'DISCORD_CATALOG_CHANNEL_ID',
  discord_story_channel_id: 'DISCORD_STORY_CHANNEL_ID',
  discord_qa_channel_id: 'DISCORD_QA_CHANNEL_ID',
  discord_ingest_channel_ids: 'DISCORD_INGEST_CHANNEL_IDS',
  discord_webhook_url: 'DISCORD_WEBHOOK_URL',
  dashboard_url: 'DASHBOARD_URL',
  poll_interval_minutes: 'POLL_INTERVAL_MINUTES',
  llm_provider: 'LLM_PROVIDER',
  llm_api_key: 'GEMINI_API_KEY',
  llm_model: 'LLM_MODEL',
  llm_base_url: 'LLM_BASE_URL',
  wtf_supabase_url: 'WTF_SUPABASE_URL',
  wtf_supabase_service_key: 'WTF_SUPABASE_SERVICE_KEY',
  wtf_admin_url: 'WTF_ADMIN_URL',
  bsky_identifier: 'BSKY_IDENTIFIER',
  bsky_app_password: 'BSKY_APP_PASSWORD',
  bsky_pds_url: 'BSKY_PDS_URL',
  x_bearer_token: 'X_BEARER_TOKEN',
  x_rss_bridge_url: 'X_RSS_BRIDGE_URL',
};

const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setStmt = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

export function getSetting(key) {
  const row = getStmt.get(key);
  if (row && row.value !== '' && row.value != null) return row.value;
  if (key === 'llm_api_key' && process.env.LLM_API_KEY) return process.env.LLM_API_KEY;
  const envKey = ENV_MAP[key];
  if (envKey && process.env[envKey]) return process.env[envKey];
  return DEFAULT_SETTINGS[key] ?? '';
}
export const num = (key) => Number(getSetting(key)) || 0;
export const bool = (key) => String(getSetting(key)).toLowerCase() === 'true';
export function setSetting(key, value) { setStmt.run(key, value == null ? '' : String(value)); }

const INTERNAL_KEYS = new Set(['seeded', 'sources_seeded', 'last_digest_date']);

export function allSettings({ masked = true } = {}) {
  const out = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (INTERNAL_KEYS.has(key)) continue;
    const value = getSetting(key);
    if (SECRET_KEYS.has(key) && masked) {
      const hasDb = !!(getStmt.get(key)?.value);
      const fromEnv = !hasDb && ((key === 'llm_api_key' && process.env.LLM_API_KEY) || (ENV_MAP[key] && process.env[ENV_MAP[key]]));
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

// ---------- seed starter multi-source feeds once (safe for v1 upgrades) ----------
if (getSetting('sources_seeded') !== 'true') {
  const insSrc = db.prepare('INSERT OR IGNORE INTO sources(type, name, config_json, enabled) VALUES(?, ?, ?, ?)');
  tx(() => {
    for (const s of SEED_SOURCES) {
      insSrc.run(s.type, s.name, JSON.stringify(s.config || {}), s.enabled ? 1 : 0);
    }
  });
  setSetting('sources_seeded', 'true');
}

// ---------- migrate broken default source URLs on existing v2 databases ----------
export const GBATEMP_LEGACY_URL = 'https://gbatemp.net/forums/index.rss';
export const GBATEMP_GOOGLE_NEWS_RSS = 'https://news.google.com/rss/search?q=site:gbatemp.net+when:3d&hl=en-US&gl=US&ceid=US:en';

export function migrateBrokenDefaultSources(database = db) {
  const rows = database.prepare("SELECT id, config_json FROM sources WHERE type = 'rss'").all();
  let migrated = 0;
  for (const row of rows) {
    try {
      const cfg = JSON.parse(row.config_json || '{}');
      if (cfg.url === GBATEMP_LEGACY_URL) {
        cfg.url = GBATEMP_GOOGLE_NEWS_RSS;
        database.prepare('UPDATE sources SET config_json = ?, last_error = NULL WHERE id = ?')
          .run(JSON.stringify(cfg), row.id);
        migrated++;
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return migrated;
}
migrateBrokenDefaultSources(db);
