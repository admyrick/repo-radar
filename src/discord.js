// Discord alerts. With a bot token + channel id: a gateway bot with Track / Dismiss buttons
// (outbound connection only, so no public URL is needed). With only a webhook URL: plain embeds.
import {
  Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, Events,
} from 'discord.js';
import { db, getSetting, num } from './db.js';
import { getRepo, setStatus, onStatusChange } from './repos.js';

let client = null;
let ready = false;
export const discordState = { mode: 'off', connected: false, error: null, user: null };

const COLORS = { inbox: 0x5865f2, tracked: 0x3ba55d, dismissed: 0x4f545c, release: 0xf0b232, tag: 0xe67e22, push: 0x95a5a6,
  stars: 0xfee75c, readme: 0x00b0f4, description: 0x9b59b6, archived: 0xed4245, missing: 0xed4245 };
const ICONS = { release: '🚀', tag: '🏷️', push: '⬆️', stars: '⭐', readme: '📄', description: '✏️', archived: '📦', missing: '❓' };

const dashboardLink = (path = '') => {
  const base = getSetting('dashboard_url').replace(/\/$/, '');
  return base ? `${base}/${path}` : null;
};
const relTime = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? `<t:${Math.floor(t / 1000)}:R>` : '—'; };
const trunc = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');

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
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`rr:track:${repo.id}`).setLabel('Track').setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`rr:dismiss:${repo.id}`).setLabel('Dismiss').setStyle(ButtonStyle.Secondary).setDisabled(disabled),
    new ButtonBuilder().setLabel('GitHub').setStyle(ButtonStyle.Link).setURL(repo.html_url),
  );
  return row;
}

function keywordNames(ids = []) {
  if (!ids.length) return [];
  const rows = db.prepare(`SELECT query FROM keywords WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  return rows.map((r) => r.query);
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------
async function channel() {
  if (!client || !ready) return null;
  const id = getSetting('discord_channel_id');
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

async function send({ embeds, components }) {
  const ch = await channel();
  if (ch) return ch.send({ embeds, components });
  if (getSetting('discord_webhook_url')) {
    // Webhooks can't carry interactive buttons; drop them.
    return webhookSend({ embeds: embeds.map((e) => e.toJSON()) });
  }
  return null;
}

const enabled = () => !!((client && ready && getSetting('discord_channel_id')) || getSetting('discord_webhook_url'));

export async function notifyNewRepos(repos) {
  if (!repos.length || !enabled()) return;
  const threshold = num('discord_digest_threshold') || 8;
  if (repos.length <= threshold) {
    for (const repo of repos) {
      const msg = await send({ embeds: [repoEmbed(repo)], components: [triageRow(repo)] });
      if (msg?.id && client && ready) db.prepare('UPDATE repos SET discord_message_id = ? WHERE id = ?').run(msg.id, repo.id);
    }
    return;
  }
  // Digest: one message, top repos by stars.
  const top = [...repos].sort((a, b) => b.stars - a.stars).slice(0, 15);
  const lines = top.map((r) => `**[${trunc(r.full_name, 60)}](${r.html_url})** · ⭐ ${r.stars}${r.language ? ` · ${r.language}` : ''}\n${trunc(r.description || '', 110)}`);
  const link = dashboardLink('#inbox');
  const e = new EmbedBuilder()
    .setColor(COLORS.inbox)
    .setTitle(`📡 ${repos.length} new repos in your inbox`)
    .setDescription(trunc(lines.join('\n\n'), 4000))
    .setFooter({ text: repos.length > top.length ? `Top ${top.length} by stars. Review the rest in the dashboard.` : 'Review in the dashboard.' });
  if (link) e.setURL(link);
  await send({ embeds: [e], components: [] });
}

export async function notifyEvents() {
  if (!enabled()) return;
  const types = getSetting('discord_notify_events').split(',').map((s) => s.trim()).filter(Boolean);
  if (!types.length) return;
  const pending = db.prepare(`
    SELECT e.*, r.full_name, r.avatar_url, r.html_url AS repo_url FROM events e JOIN repos r ON r.id = e.repo_id
    WHERE e.notified = 0 AND r.status != 'dismissed' AND e.type IN (${types.map(() => '?').join(',')})
    ORDER BY e.id ASC LIMIT 200`).all(...types);
  // Mark everything not selected for Discord as handled too, so changing the setting later doesn't flood.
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
      await send({ embeds: [e], components: [] });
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
  await send({ embeds: [e], components: [] });
  for (const ev of pending) mark.run(ev.id);
}

export async function sendTest() {
  if (!enabled()) throw new Error('Discord is not configured (set a bot token + channel id, or a webhook URL).');
  const e = new EmbedBuilder().setColor(COLORS.tracked).setTitle('Repo Radar is connected').setDescription('Alerts will show up here.');
  const msg = await send({ embeds: [e], components: [] });
  if (!msg) throw new Error('Could not reach the channel. Check the channel id and that the bot can post there.');
  return true;
}

// ---------------------------------------------------------------------------
// Bot lifecycle
// ---------------------------------------------------------------------------
export async function startDiscord() {
  await stopDiscord();
  const token = getSetting('discord_bot_token');
  discordState.error = null;
  if (!token) {
    discordState.mode = getSetting('discord_webhook_url') ? 'webhook' : 'off';
    discordState.connected = discordState.mode === 'webhook';
    return;
  }
  discordState.mode = 'bot';
  client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.once(Events.ClientReady, (c) => {
    ready = true;
    discordState.connected = true;
    discordState.user = c.user.tag;
    console.log(`[discord] logged in as ${c.user.tag}`);
  });
  client.on(Events.InteractionCreate, handleInteraction);
  client.on(Events.Error, (e) => { discordState.error = e.message; });
  try {
    await client.login(token);
  } catch (e) {
    discordState.error = e.message;
    discordState.connected = false;
    console.error('[discord] login failed:', e.message);
    client = null;
  }
}

export async function stopDiscord() {
  ready = false;
  discordState.connected = false;
  discordState.user = null;
  if (client) { await client.destroy().catch(() => {}); client = null; }
}

async function handleInteraction(interaction) {
  if (!interaction.isButton()) return;
  const [ns, action, idStr] = interaction.customId.split(':');
  if (ns !== 'rr') return;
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
}

// Reflect dashboard triage on the original Discord message.
onStatusChange(async (repo, from, by) => {
  if (!repo.discord_message_id || String(by).startsWith('discord:')) return;
  const ch = await channel();
  if (!ch) return;
  const msg = await ch.messages.fetch(repo.discord_message_id).catch(() => null);
  if (!msg) return;
  const label = repo.status === 'tracked' ? '✅ Tracked from dashboard' : repo.status === 'dismissed' ? '🚫 Dismissed from dashboard' : 'Back in inbox';
  await msg.edit({
    embeds: [repoEmbed(repo).setFooter({ text: label })],
    components: [triageRow(repo, repo.status !== 'inbox')],
  });
});

export { getRepo };
