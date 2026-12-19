// 4-Channel Interactive Discord Triage Bot & Announcement Ingest:
//   #repo-watch     (discord_channel_id)         - GitHub repo discoveries & tracked updates
//   #catalog-drafts (discord_catalog_channel_id) - handhelds.wtf drafts with [Publish to WTF]
//   #story-pitches  (discord_story_channel_id)   - retrohandhelds.gg pitches with [Claim Story]
//   #qa-alerts      (discord_qa_channel_id)      - non-trivial QA & scraper alerts
// Also listens on configured discord_ingest_channel_ids (Channel 6) for OEM/CFW announcements.
import {
  Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, Events,
} from 'discord.js';
import { db, getSetting, setSetting, num, today } from './db.js';
import { getRepo, setStatus, onStatusChange } from './repos.js';
import { getCluster, setClusterStatus, onClusterChange, ingestSignals } from './clustering.js';
import { discordMessageToSignal } from './adapters/index.js';
import {
  autoStageClusters,
  isWtfConfigured,
  publishCandidateToWtf,
  syncCandidateStatusToWtf,
  wtfAdminDraftsUrl,
} from './wtfSync.js';

let client = null;
let ready = false;
export const discordState = {
  mode: 'off',
  connected: false,
  error: null,
  user: null,
  ingest_enabled: false,
  channels: { watch: false, catalog: false, story: false, qa: false },
};

const COLORS = {
  inbox: 0x5865f2, tracked: 0x3ba55d, dismissed: 0x4f545c, release: 0xf0b232, tag: 0xe67e22,
  push: 0x95a5a6, stars: 0xfee75c, readme: 0x00b0f4, description: 0x9b59b6, archived: 0xed4245, missing: 0xed4245,
  catalog: 0x3dbe8f, story: 0x8f8cf2, claimed: 0x3ba55d, backlog: 0xf0b232, qa_error: 0xed4245, qa_warning: 0xf0b232, qa_info: 0x00b0f4,
};
const ICONS = { release: '🚀', tag: '🏷️', push: '⬆️', stars: '⭐', readme: '📄', description: '✏️', archived: '📦', missing: '❓' };

const dashboardLink = (hash = '') => {
  const base = getSetting('dashboard_url').replace(/\/$/, '');
  return base ? `${base}/${hash}` : null;
};
const relTime = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? `<t:${Math.floor(t / 1000)}:R>` : '—'; };
const trunc = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');

function channelIdFor(kind) {
  const fallback = getSetting('discord_channel_id');
  if (kind === 'catalog') return getSetting('discord_catalog_channel_id') || fallback;
  if (kind === 'story') return getSetting('discord_story_channel_id') || fallback;
  if (kind === 'qa') return getSetting('discord_qa_channel_id') || fallback;
  return fallback;
}

function ingestChannelIds() {
  return new Set(
    getSetting('discord_ingest_channel_ids')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function updateChannelFlags() {
  discordState.channels = {
    watch: !!channelIdFor('watch'),
    catalog: !!channelIdFor('catalog'),
    story: !!channelIdFor('story'),
    qa: !!channelIdFor('qa'),
  };
}

// ---------------------------------------------------------------------------
// Embeds & Buttons
// ---------------------------------------------------------------------------
function keywordNames(ids = []) {
  if (!ids.length) return [];
  const rows = db.prepare(`SELECT query FROM keywords WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  return rows.map((r) => r.query);
}

function repoEmbed(repo) {
  const kwNames = keywordNames(repo.matched_keywords);
  const e = new EmbedBuilder()
    .setColor(repo.status === 'tracked' ? COLORS.tracked : repo.status === 'dismissed' ? COLORS.dismissed : COLORS.inbox)
    .setTitle(trunc(repo.full_name, 250))
    .setURL(repo.html_url)
    .setDescription(trunc(repo.description || '*No description*', 400))
    .addFields(
      { name: 'Stars', value: String(repo.stars ?? 0), inline: true },
      { name: 'Language', value: repo.language || '—', inline: true },
      { name: repo.source === 'new' ? 'Created' : 'Last push', value: relTime(repo.source === 'new' ? repo.gh_created_at : repo.gh_pushed_at), inline: true },
    )
    .setFooter({ text: `${repo.source === 'new' ? 'New repo' : 'Recently active'} · matched: ${trunc(kwNames.join(', '), 150) || '—'}` });
  if (repo.avatar_url) e.setThumbnail(repo.avatar_url);
  if (repo.topics?.length) e.addFields({ name: 'Topics', value: trunc(repo.topics.slice(0, 10).join(' · '), 1000) });
  return e;
}

function triageRow(repo, disabled = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`rr:track:${repo.id}`).setLabel('Track').setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`rr:dismiss:${repo.id}`).setLabel('Dismiss').setStyle(ButtonStyle.Secondary).setDisabled(disabled),
    new ButtonBuilder().setLabel('GitHub').setStyle(ButtonStyle.Link).setURL(repo.html_url),
  );
}

function catalogClusterEmbed(c, footerOverride = null) {
  const sources = (c.source_types || []).join(' · ') || 'discovery';
  const osList = (c.enriched_payload?.supported_os || []).join(', ') || '—';
  const color = c.status === 'published' ? COLORS.tracked : c.status === 'dismissed' ? COLORS.dismissed : COLORS.catalog;
  const e = new EmbedBuilder()
    .setColor(color)
    .setTitle(trunc(`📦 ${c.enriched_payload?.name || c.title}`, 250))
    .setURL(c.canonical_url)
    .setDescription(trunc(c.summary || '*No summary*', 450))
    .addFields(
      { name: 'Target Table', value: `\`${c.target_table}\``, inline: true },
      { name: 'Catalog Score', value: `${c.catalog_score}/100`, inline: true },
      { name: 'OS', value: osList, inline: true },
      { name: 'Signals', value: `${c.signal_count} (${sources})`, inline: true },
    )
    .setFooter({ text: footerOverride || trunc(`${c.scoring_method} · ${c.scoring_reason || 'handhelds.wtf draft'}`, 200) });
  if (c.github_repo) {
    e.addFields({ name: 'GitHub', value: `\`${c.github_repo}\``, inline: true });
  }
  return e;
}

function catalogButtons(c, disabled = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`cl:publish:${c.id}`)
      .setLabel(isWtfConfigured() ? 'Publish to WTF' : 'Mark Published')
      .setStyle(ButtonStyle.Success)
      .setDisabled(disabled),
    new ButtonBuilder().setCustomId(`cl:watch:${c.id}`).setLabel('Watch').setStyle(ButtonStyle.Primary).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`cl:dismiss:${c.id}`).setLabel('Dismiss').setStyle(ButtonStyle.Secondary).setDisabled(disabled),
    new ButtonBuilder().setLabel('Edit in Admin').setStyle(ButtonStyle.Link).setURL(wtfAdminDraftsUrl()),
  );
}

function storyClusterEmbed(c, footerOverride = null) {
  const sources = (c.source_types || []).join(' · ') || 'signal';
  const color = c.status === 'claimed_story' ? COLORS.claimed : c.status === 'backlog' ? COLORS.backlog : c.status === 'dismissed' ? COLORS.dismissed : COLORS.story;
  const links = (c.signals || []).slice(0, 4).map((s) => `• [${trunc(s.source_type, 20)}: ${trunc(s.title, 70)}](${s.url})`).join('\n');
  const e = new EmbedBuilder()
    .setColor(color)
    .setTitle(trunc(`📰 ${c.title}`, 250))
    .setURL(c.canonical_url)
    .setDescription(trunc([c.story_angle ? `**Pitch:** ${c.story_angle}` : null, c.summary, links ? `\n${links}` : null].filter(Boolean).join('\n'), 1800))
    .addFields(
      { name: 'Story Score', value: `${c.story_score}/100`, inline: true },
      { name: 'Priority', value: String(c.priority || 'medium').toUpperCase(), inline: true },
      { name: 'Mentions', value: `${c.signal_count} (${sources})`, inline: true },
    )
    .setFooter({ text: footerOverride || trunc(`${c.scoring_method} · ${c.scoring_reason || 'retrohandhelds.gg pitch'}`, 200) });
  return e;
}

function storyButtons(c, disabled = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`cl:claim:${c.id}`).setLabel('Claim Story').setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`cl:backlog:${c.id}`).setLabel('Save to Backlog').setStyle(ButtonStyle.Primary).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`cl:dismiss:${c.id}`).setLabel('Dismiss').setStyle(ButtonStyle.Secondary).setDisabled(disabled),
    new ButtonBuilder().setLabel('Open Source').setStyle(ButtonStyle.Link).setURL(c.canonical_url),
  );
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------
async function fetchChannel(kind = 'watch') {
  if (!client || !ready) return null;
  const id = channelIdFor(kind);
  if (!id) return null;
  return client.channels.fetch(id).catch(() => null);
}

async function webhookSend(payload) {
  const url = getSetting('discord_webhook_url');
  if (!url) return null;
  const res = await fetch(`${url}?wait=true`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'Repo Radar', ...payload }),
  });
  if (!res.ok) throw new Error(`Webhook ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function sendTo(kind, { embeds, components = [] }) {
  const ch = await fetchChannel(kind);
  if (ch) return ch.send({ embeds, components });
  if (getSetting('discord_webhook_url')) {
    return webhookSend({ embeds: embeds.map((e) => e.toJSON()) });
  }
  return null;
}

const enabledFor = (kind = 'watch') => !!((client && ready && channelIdFor(kind)) || getSetting('discord_webhook_url'));

export async function notifyNewRepos(repos) {
  if (!repos.length || !enabledFor('watch')) return;
  const threshold = num('discord_digest_threshold') || 8;
  if (repos.length <= threshold) {
    for (const repo of repos) {
      const msg = await sendTo('watch', { embeds: [repoEmbed(repo)], components: [triageRow(repo)] });
      if (msg?.id && client && ready) db.prepare('UPDATE repos SET discord_message_id = ? WHERE id = ?').run(msg.id, repo.id);
    }
    return;
  }
  const top = [...repos].sort((a, b) => b.stars - a.stars).slice(0, 15);
  const lines = top.map((r) => `**[${trunc(r.full_name, 60)}](${r.html_url})** · ⭐ ${r.stars}${r.language ? ` · ${r.language}` : ''}\n${trunc(r.description || '', 110)}`);
  const link = dashboardLink('#inbox');
  const e = new EmbedBuilder()
    .setColor(COLORS.inbox)
    .setTitle(`📡 ${repos.length} new repos in your inbox`)
    .setDescription(trunc(lines.join('\n\n'), 4000))
    .setFooter({ text: repos.length > top.length ? `Top ${top.length} by stars. Review the rest in the dashboard.` : 'Review in the dashboard.' });
  if (link) e.setURL(link);
  await sendTo('watch', { embeds: [e], components: [] });
}

export async function notifyEvents() {
  if (!enabledFor('watch')) return;
  const types = getSetting('discord_notify_events').split(',').map((s) => s.trim()).filter(Boolean);
  if (!types.length) return;
  const pending = db.prepare(`
    SELECT e.*, r.full_name, r.avatar_url, r.html_url AS repo_url FROM events e JOIN repos r ON r.id = e.repo_id
    WHERE e.notified = 0 AND r.status != 'dismissed' AND e.type IN (${types.map(() => '?').join(',')})
    ORDER BY e.id ASC LIMIT 200`).all(...types);
  db.prepare(`UPDATE events SET notified = 1 WHERE notified = 0 AND type NOT IN (${types.map(() => '?').join(',')})`).run(...types);
  if (!pending.length) return;

  const threshold = num('discord_digest_threshold') || 8;
  const mark = db.prepare('UPDATE events SET notified = 1 WHERE id = ?');
  if (pending.length <= threshold) {
    for (const ev of pending) {
      const e = new EmbedBuilder()
        .setColor(COLORS[ev.type] || COLORS.inbox)
        .setTitle(trunc(`${ICONS[ev.type] || '•'} ${ev.title}`, 250))
        .setURL(ev.url || ev.repo_url);
      if (ev.body) e.setDescription(trunc(ev.body, 1000));
      if (ev.avatar_url) e.setThumbnail(ev.avatar_url);
      await sendTo('watch', { embeds: [e], components: [] });
      mark.run(ev.id);
    }
    return;
  }
  const lines = pending.slice(0, 25).map((ev) => `${ICONS[ev.type] || '•'} [${trunc(ev.title, 90)}](${ev.url || ev.repo_url})`);
  const e = new EmbedBuilder()
    .setColor(COLORS.release)
    .setTitle(`🛰️ ${pending.length} updates on tracked repos`)
    .setDescription(trunc(lines.join('\n'), 4000));
  const link = dashboardLink('#activity');
  if (link) e.setURL(link);
  if (pending.length > 25) e.setFooter({ text: `${pending.length - 25} more in the dashboard` });
  await sendTo('watch', { embeds: [e], components: [] });
  for (const ev of pending) mark.run(ev.id);
}

/** Immediately notify high-priority clusters to #catalog-drafts and/or #story-pitches. */
export async function notifyHighPriorityClusters(clusters = []) {
  const high = num('discord_high_score_threshold') || 78;
  let sentCatalog = 0;
  let sentStory = 0;

  for (const raw of clusters) {
    const c = getCluster(raw.id);
    if (!c || c.status === 'dismissed' || c.status === 'published') continue;

    // #catalog-drafts (high catalog score)
    if (!c.notified_catalog && c.target_table !== 'story_only' && c.catalog_score >= high && enabledFor('catalog')) {
      const msg = await sendTo('catalog', {
        embeds: [catalogClusterEmbed(c)],
        components: [catalogButtons(c)],
      });
      db.prepare('UPDATE clusters SET notified_catalog = 1, discord_catalog_msg_id = COALESCE(?, discord_catalog_msg_id) WHERE id = ?')
        .run(msg?.id || null, c.id);
      sentCatalog++;
    }

    // #story-pitches (high story score)
    if (!c.notified_story && c.story_score >= high && enabledFor('story')) {
      const msg = await sendTo('story', {
        embeds: [storyClusterEmbed(c)],
        components: [storyButtons(c)],
      });
      db.prepare('UPDATE clusters SET notified_story = 1, discord_story_msg_id = COALESCE(?, discord_story_msg_id) WHERE id = ?')
        .run(msg?.id || null, c.id);
      sentStory++;
    }
  }
  return { sentCatalog, sentStory };
}

/** Send daily digest of medium-priority unnotified clusters to #catalog-drafts & #story-pitches. */
export async function sendDailyDigest({ force = false } = {}) {
  const curDay = today();
  if (!force) {
    if (getSetting('last_digest_date') === curDay) return { skipped: true };
    const targetHour = num('discord_digest_hour') || 9;
    if (new Date().getHours() < targetHour) return { skipped: true };
  }

  const med = num('discord_medium_score_threshold') || 55;
  const catalogItems = db.prepare(`
    SELECT * FROM clusters
    WHERE status = 'staged' AND notified_catalog = 0 AND target_table != 'story_only' AND catalog_score >= ?
    ORDER BY catalog_score DESC, signal_count DESC LIMIT 15
  `).all(med);

  const storyItems = db.prepare(`
    SELECT * FROM clusters
    WHERE status IN ('staged', 'backlog') AND notified_story = 0 AND story_score >= ?
    ORDER BY story_score DESC, signal_count DESC LIMIT 15
  `).all(med);

  let sent = 0;
  if (catalogItems.length > 0 && enabledFor('catalog')) {
    const lines = catalogItems.map((c) => `• **[${trunc(c.title, 70)}](${c.canonical_url})** · \`${c.target_table}\` · Score ${c.catalog_score}`);
    const e = new EmbedBuilder()
      .setColor(COLORS.catalog)
      .setTitle(`📦 Daily Catalog Drafts Digest (${catalogItems.length})`)
      .setDescription(trunc(lines.join('\n'), 3900))
      .setFooter({ text: 'Review & 1-click publish in the dashboard or handhelds.wtf Admin Inbox.' });
    const link = dashboardLink('#catalog');
    if (link) e.setURL(link);
    await sendTo('catalog', { embeds: [e], components: [] });
    const mark = db.prepare('UPDATE clusters SET notified_catalog = 1 WHERE id = ?');
    for (const c of catalogItems) mark.run(c.id);
    sent += catalogItems.length;
  }

  if (storyItems.length > 0 && enabledFor('story')) {
    const lines = storyItems.map((c) => `• **[${trunc(c.title, 70)}](${c.canonical_url})** · Story ${c.story_score}/100${c.signal_count > 1 ? ` · ${c.signal_count} sources` : ''}`);
    const e = new EmbedBuilder()
      .setColor(COLORS.story)
      .setTitle(`📰 Daily Story Pitches Digest (${storyItems.length})`)
      .setDescription(trunc(lines.join('\n'), 3900))
      .setFooter({ text: 'Claim stories or save to backlog in the dashboard.' });
    const link = dashboardLink('#stories');
    if (link) e.setURL(link);
    await sendTo('story', { embeds: [e], components: [] });
    const mark = db.prepare('UPDATE clusters SET notified_story = 1 WHERE id = ?');
    for (const c of storyItems) mark.run(c.id);
    sent += storyItems.length;
  }

  setSetting('last_digest_date', curDay);
  return { skipped: false, catalog: catalogItems.length, stories: storyItems.length, sent };
}

/** Post a QA or scraper escalation alert to #qa-alerts. */
export async function notifyQaAlert(alert) {
  if (!enabledFor('qa')) return null;
  const color = alert.severity === 'error' ? COLORS.qa_error : alert.severity === 'info' ? COLORS.qa_info : COLORS.qa_warning;
  const e = new EmbedBuilder()
    .setColor(color)
    .setTitle(trunc(`⚠️ [${alert.source_site}] ${alert.title}`, 250))
    .setDescription(trunc(alert.detail || 'Requires manual review.', 1500))
    .setFooter({ text: `Severity: ${alert.severity} · ${alert.source_site}` });
  if (alert.url) e.setURL(alert.url);
  const msg = await sendTo('qa', { embeds: [e], components: [] });
  if (alert.id) {
    db.prepare('UPDATE qa_alerts SET notified = 1, discord_message_id = ? WHERE id = ?')
      .run(msg?.id || null, alert.id);
  }
  return msg;
}

export async function sendTest(kind = 'watch') {
  if (!enabledFor(kind)) throw new Error('Discord is not configured (set a bot token + channel id, or a webhook URL).');
  const labels = {
    watch: '#repo-watch',
    catalog: '#catalog-drafts',
    story: '#story-pitches',
    qa: '#qa-alerts',
  };
  const e = new EmbedBuilder()
    .setColor(COLORS.tracked)
    .setTitle(`Repo Radar Hub connected (${labels[kind] || kind})`)
    .setDescription('Alerts and interactive triage cards will appear here.');
  const msg = await sendTo(kind, { embeds: [e], components: [] });
  if (!msg) throw new Error('Could not reach the channel. Check the channel id and bot permissions.');
  return true;
}

// ---------------------------------------------------------------------------
// Bot lifecycle (with safe fallback if MessageContent privileged intent is off)
// ---------------------------------------------------------------------------
async function connectClient(token, intents) {
  const c = new Client({ intents });
  c.once(Events.ClientReady, (bot) => {
    ready = true;
    discordState.connected = true;
    discordState.user = bot.user.tag;
    discordState.ingest_enabled = intents.includes(GatewayIntentBits.GuildMessages);
    updateChannelFlags();
    console.log(`[discord] logged in as ${bot.user.tag}${discordState.ingest_enabled ? ' (announcement ingest on)' : ''}`);
  });
  c.on(Events.InteractionCreate, handleInteraction);
  c.on(Events.MessageCreate, handleIngestMessage);
  c.on(Events.Error, (e) => { discordState.error = e.message; });
  await c.login(token);
  return c;
}

export async function startDiscord() {
  await stopDiscord();
  updateChannelFlags();
  const token = getSetting('discord_bot_token');
  discordState.error = null;
  if (!token) {
    discordState.mode = getSetting('discord_webhook_url') ? 'webhook' : 'off';
    discordState.connected = discordState.mode === 'webhook';
    return;
  }
  discordState.mode = 'bot';
  const wantsIngest = ingestChannelIds().size > 0;
  const preferredIntents = wantsIngest
    ? [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]
    : [GatewayIntentBits.Guilds];

  try {
    client = await connectClient(token, preferredIntents);
  } catch (e) {
    // Graceful retry without privileged MessageContent intent if not toggled on in Discord Dev Portal
    if (wantsIngest && /disallowed intents/i.test(String(e.message))) {
      console.warn('[discord] MessageContent intent not enabled on bot; retrying with Guilds + GuildMessages.');
      try {
        client = await connectClient(token, [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages]);
        discordState.error = 'Connected (enable Message Content intent in Discord Developer Portal for full announcement text)';
        return;
      } catch (e2) {
        discordState.error = e2.message;
      }
    } else {
      discordState.error = e.message;
    }
    discordState.connected = false;
    console.error('[discord] login failed:', discordState.error);
    client = null;
  }
}

export async function stopDiscord() {
  ready = false;
  discordState.connected = false;
  discordState.user = null;
  discordState.ingest_enabled = false;
  if (client) { await client.destroy().catch(() => {}); client = null; }
}

// Channel 6: Watch bridged/followed public CFW & OEM announcement channels
async function handleIngestMessage(message) {
  try {
    if (!message || message.author?.id === client?.user?.id) return;
    const watched = ingestChannelIds();
    if (!watched.has(message.channelId)) return;
    const sig = discordMessageToSignal(message);
    if (!sig) return;
    const res = await ingestSignals([sig], { scoreNow: true });
    if (res.clusters.length > 0) {
      await autoStageClusters(res.clusters).catch(() => {});
      await notifyHighPriorityClusters(res.clusters).catch(() => {});
    }
  } catch (e) {
    console.error('[discord-ingest]', e.message);
  }
}

// Interactive Button Triage (both legacy rr:* and Phase 2 cl:*)
async function handleInteraction(interaction) {
  if (!interaction.isButton()) return;
  const [ns, action, idStr] = interaction.customId.split(':');

  if (ns === 'rr') {
    const id = Number(idStr);
    try {
      const status = action === 'track' ? 'tracked' : 'dismissed';
      const repo = setStatus(id, status, `discord:${interaction.user.username}`);
      await interaction.update({
        embeds: [repoEmbed(repo).setFooter({ text: `${status === 'tracked' ? '✅ Tracked' : '🚫 Dismissed'} by ${interaction.user.username}` })],
        components: [triageRow(repo, true)],
      });
    } catch (e) {
      await interaction.reply({ content: `Couldn't update: ${e.message}`, ephemeral: true }).catch(() => {});
    }
    return;
  }

  if (ns === 'cl') {
    const id = Number(idStr);
    const actor = `discord:${interaction.user.username}`;
    try {
      const cluster = getCluster(id);
      if (!cluster) throw new Error('Cluster not found');

      if (action === 'publish') {
        await interaction.deferUpdate();
        let footer;
        let updated;
        if (isWtfConfigured()) {
          const result = await publishCandidateToWtf(cluster);
          updated = setClusterStatus(
            id,
            result.mode === 'published' ? 'published' : 'staged',
            actor,
            { wtf_candidate_id: result.candidate_id, wtf_promoted_id: result.promoted_entity_id },
          );
          footer = result.mode === 'published'
            ? `✅ Published to handhelds.wtf (${result.table}) by ${interaction.user.username}`
            : `📋 Staged in handhelds.wtf Admin Inbox by ${interaction.user.username}`;
        } else {
          updated = setClusterStatus(id, 'published', actor);
          footer = `✅ Marked Published by ${interaction.user.username} (connect Supabase in Settings for auto-write)`;
        }
        await interaction.editReply({
          embeds: [catalogClusterEmbed(updated, footer)],
          components: [catalogButtons(updated, updated.status === 'published')],
        });
        return;
      }

      const statusMap = {
        watch: 'watching',
        claim: 'claimed_story',
        backlog: 'backlog',
        dismiss: 'dismissed',
      };
      const nextStatus = statusMap[action];
      if (!nextStatus) return;

      const updated = setClusterStatus(id, nextStatus, actor);
      await syncCandidateStatusToWtf(updated).catch(() => {});

      const isStoryMsg = interaction.message?.id && interaction.message.id === updated.discord_story_msg_id;
      const labels = {
        watching: `👀 Watching (${interaction.user.username})`,
        claimed_story: `✍️ Story Claimed by ${interaction.user.username}`,
        backlog: `📌 Saved to Backlog by ${interaction.user.username}`,
        dismissed: `🚫 Dismissed by ${interaction.user.username}`,
      };
      await interaction.update({
        embeds: [isStoryMsg ? storyClusterEmbed(updated, labels[nextStatus]) : catalogClusterEmbed(updated, labels[nextStatus])],
        components: [isStoryMsg ? storyButtons(updated, nextStatus === 'dismissed' || nextStatus === 'claimed_story') : catalogButtons(updated, nextStatus === 'dismissed')],
      });
    } catch (e) {
      const msg = `Couldn't update cluster: ${e.message}`;
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({ content: msg, ephemeral: true }).catch(() => {});
      } else {
        await interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
      }
    }
  }
}

// Reflect dashboard repo triage back to Discord.
onStatusChange(async (repo, from, by) => {
  if (!repo.discord_message_id || String(by).startsWith('discord:')) return;
  const ch = await fetchChannel('watch');
  if (!ch) return;
  const msg = await ch.messages.fetch(repo.discord_message_id).catch(() => null);
  if (!msg) return;
  const label = repo.status === 'tracked' ? '✅ Tracked from dashboard' : repo.status === 'dismissed' ? '🚫 Dismissed from dashboard' : 'Back in inbox';
  await msg.edit({
    embeds: [repoEmbed(repo).setFooter({ text: label })],
    components: [triageRow(repo, repo.status !== 'inbox')],
  });
});

// Reflect dashboard cluster triage back to Discord + handhelds.wtf Supabase.
onClusterChange(async (cluster, from, by) => {
  await syncCandidateStatusToWtf(cluster).catch(() => {});
  if (String(by).startsWith('discord:')) return;

  const statusText = {
    published: '✅ Published from dashboard',
    claimed_story: '✍️ Claimed from dashboard',
    backlog: '📌 Saved to backlog from dashboard',
    watching: '👀 Watching from dashboard',
    dismissed: '🚫 Dismissed from dashboard',
    staged: 'Back in triage queue',
  }[cluster.status] || cluster.status;

  if (cluster.discord_catalog_msg_id) {
    const ch = await fetchChannel('catalog');
    const msg = ch && await ch.messages.fetch(cluster.discord_catalog_msg_id).catch(() => null);
    if (msg) {
      await msg.edit({
        embeds: [catalogClusterEmbed(cluster, statusText)],
        components: [catalogButtons(cluster, cluster.status === 'published' || cluster.status === 'dismissed')],
      }).catch(() => {});
    }
  }
  if (cluster.discord_story_msg_id) {
    const ch = await fetchChannel('story');
    const msg = ch && await ch.messages.fetch(cluster.discord_story_msg_id).catch(() => null);
    if (msg) {
      await msg.edit({
        embeds: [storyClusterEmbed(cluster, statusText)],
        components: [storyButtons(cluster, cluster.status === 'claimed_story' || cluster.status === 'dismissed')],
      }).catch(() => {});
    }
  }
});

export { getRepo };
