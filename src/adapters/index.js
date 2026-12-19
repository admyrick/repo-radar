// Channel 6 Helper (Discord Announcement ingest) + Pluggable Adapter Registry.
import { db, nowIso } from '../db.js';
import { pollGithubCatalog } from './githubCatalog.js';
import { pollReddit } from './reddit.js';
import { pollRss } from './rss.js';
import { pollBluesky } from './bluesky.js';
import { pollMastodon } from './mastodon.js';
import { pollX } from './x.js';
import { extractLinks, normalizeUrl, pickGithubRepo, safeIso } from './utils.js';

export const ADAPTERS = {
  github_catalog: pollGithubCatalog,
  reddit: pollReddit,
  rss: pollRss,
  bluesky: pollBluesky,
  mastodon: pollMastodon,
  x: pollX,
};

export const SOURCE_TYPE_LABELS = {
  github: 'GitHub Search',
  github_catalog: 'Structured Catalog (PortMaster / Obtainium)',
  reddit: 'Reddit',
  rss: 'Community Hubs & RSS',
  bluesky: 'Bluesky',
  mastodon: 'Mastodon',
  x: 'X / Twitter',
  discord_channel: 'Discord Announcements',
};

/** Convert an incoming Discord announcement message into a normalized SignalItem. */
export function discordMessageToSignal(message) {
  const embedTexts = (message.embeds || [])
    .map((e) => [e.title, e.description, e.url].filter(Boolean).join(' '))
    .join('\n');
  const fullText = [message.content || '', embedTexts].filter(Boolean).join('\n').trim();
  if (!fullText) return null;

  const links = extractLinks(fullText);
  const gh = pickGithubRepo(message.embeds?.[0]?.url, links);
  const jumpUrl = message.url || `https://discord.com/channels/${message.guildId}/${message.channelId}/${message.id}`;
  const firstLine = (message.embeds?.[0]?.title || message.content || '').split('\n')[0].trim();
  return {
    external_id: `discord:${message.channelId}:${message.id}`,
    source_type: 'discord_channel',
    canonical_url: gh ? `https://github.com/${gh}` : normalizeUrl(links[0] || jumpUrl),
    github_repo: gh,
    title: firstLine.slice(0, 140) || `Announcement in #${message.channel?.name || message.channelId}`,
    body: fullText.slice(0, 1500),
    author: message.author?.username || 'Discord',
    url: jumpUrl,
    extracted_links: links,
    metrics: {
      channel_id: message.channelId,
      channel_name: message.channel?.name || null,
    },
    published_at: safeIso(message.createdTimestamp),
  };
}

export function hydrateSource(row) {
  if (!row) return row;
  let config = {};
  try { config = JSON.parse(row.config_json || '{}'); } catch { config = {}; }
  return { ...row, enabled: !!row.enabled, config };
}

export function listSources() {
  return db.prepare('SELECT * FROM sources ORDER BY type, id').all().map(hydrateSource);
}

/** Poll one source by row object, updating its run telemetry cleanly. */
export async function pollSingleSource(sourceRow, log = () => {}) {
  const source = sourceRow.config ? sourceRow : hydrateSource(sourceRow);
  const fn = ADAPTERS[source.type];
  if (!fn) return [];
  const started = nowIso();
  try {
    const items = await fn(source);
    db.prepare('UPDATE sources SET last_run_at = ?, last_item_count = ?, last_error = NULL WHERE id = ?')
      .run(started, items.length, source.id);
    if (items.length) log(`  [${source.type}] ${source.name}: ${items.length} signals`);
    return items.map((item) => ({ ...item, source_id: source.id, source_name: source.name }));
  } catch (e) {
    db.prepare('UPDATE sources SET last_run_at = ?, last_error = ? WHERE id = ?')
      .run(started, String(e.message || e).slice(0, 300), source.id);
    log(`  [${source.type}] ${source.name} failed: ${e.message}`);
    return [];
  }
}

/** Poll all enabled pluggable sources with per-source error isolation. */
export async function pollAllSources(log = () => {}) {
  const enabled = db.prepare('SELECT * FROM sources WHERE enabled = 1 ORDER BY type, id').all().map(hydrateSource);
  const all = [];
  for (const src of enabled) {
    const items = await pollSingleSource(src, log);
    all.push(...items);
  }
  return all;
}
