// Channel 4a Adapter: Bluesky author feeds (keyless) & keyword search (free App Password auth).
import { getSetting } from '../db.js';
import {
  extractLinks,
  fetchWithTimeout,
  normalizeUrl,
  pickGithubRepo,
  safeIso,
} from './utils.js';

const BSKY_PUBLIC_API = 'https://public.api.bsky.app/xrpc';
const BSKY_AUTH_SEARCH_FALLBACK = 'https://api.bsky.app/xrpc';
const SESSION_TTL_MS = 45 * 60 * 1000;

let cachedSession = null;

export function clearBlueskySessionCache() {
  cachedSession = null;
}

function postUriToWebUrl(uri, handle) {
  const rkey = String(uri || '').split('/').pop();
  if (!rkey || !handle) return '';
  return `https://bsky.app/profile/${handle}/post/${rkey}`;
}

function mapPost(post, minLikes = 0) {
  const likes = post.likeCount || 0;
  const reposts = post.repostCount || 0;
  if (likes < minLikes && reposts < Math.max(1, Math.floor(minLikes / 2))) return null;
  const handle = post.author?.handle || '';
  const text = post.record?.text || '';
  const embedUri = post.embed?.external?.uri || post.record?.embed?.external?.uri || '';
  const embedTitle = post.embed?.external?.title || post.record?.embed?.external?.title || '';
  const webUrl = postUriToWebUrl(post.uri, handle);
  const links = extractLinks(embedUri, text);
  const gh = pickGithubRepo(embedUri, links);
  const primaryUrl = gh ? `https://github.com/${gh}` : normalizeUrl(embedUri || webUrl);
  const title = embedTitle || text.split('\n')[0].slice(0, 140) || `Bluesky post by @${handle}`;
  return {
    external_id: `bsky:${post.uri}`,
    source_type: 'bluesky',
    canonical_url: primaryUrl,
    github_repo: gh,
    title,
    body: text.slice(0, 1000),
    author: handle ? `@${handle}` : null,
    url: webUrl || primaryUrl,
    extracted_links: links,
    metrics: {
      likes,
      reposts,
      replies: post.replyCount || 0,
    },
    published_at: safeIso(post.record?.createdAt || post.indexedAt),
  };
}

async function getBlueskySession(doFetch, { forceRefresh = false } = {}) {
  const identifier = getSetting('bsky_identifier').replace(/^@/, '').trim();
  const password = getSetting('bsky_app_password').trim();
  if (!identifier || !password) return null;

  const pdsHost = (getSetting('bsky_pds_url') || 'https://bsky.social').trim().replace(/\/+$/, '');
  const cacheKey = `${pdsHost}|${identifier}|${password}`;
  if (!forceRefresh && cachedSession && cachedSession.cacheKey === cacheKey
      && (Date.now() - cachedSession.createdAt) < SESSION_TTL_MS) {
    return cachedSession;
  }

  const res = await doFetch(`${pdsHost}/xrpc/com.atproto.server.createSession`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ identifier, password }),
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 160);
    throw new Error(`Bluesky login failed (${res.status}): ${body || 'check handle & App Password in Settings'}`);
  }
  const json = await res.json();
  if (!json?.accessJwt) throw new Error('Bluesky login returned no accessJwt');

  cachedSession = {
    cacheKey,
    pdsHost,
    accessJwt: json.accessJwt,
    createdAt: Date.now(),
  };
  return cachedSession;
}

export async function pollBluesky(source, { fetchImpl = fetchWithTimeout } = {}) {
  const cfg = source.config || {};
  const limit = Math.min(50, Math.max(5, Number(cfg.limit) || 25));
  const minLikes = Number(cfg.min_likes) || 0;

  if (cfg.actor) {
    const url = `${BSKY_PUBLIC_API}/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(cfg.actor)}&limit=${limit}`;
    const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Bluesky author feed failed (${res.status})`);
    const json = await res.json();
    return (json.feed || []).map((f) => mapPost(f.post, minLikes)).filter(Boolean);
  }

  if (cfg.query) {
    const qs = `q=${encodeURIComponent(cfg.query)}&sort=latest&limit=${limit}`;
    const session = await getBlueskySession(fetchImpl);
    if (session) {
      let res = await fetchImpl(`${session.pdsHost}/xrpc/app.bsky.feed.searchPosts?${qs}`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${session.accessJwt}` },
      });
      if (res.status === 401 || res.status === 400) {
        const refreshed = await getBlueskySession(fetchImpl, { forceRefresh: true });
        if (refreshed) {
          res = await fetchImpl(`${refreshed.pdsHost}/xrpc/app.bsky.feed.searchPosts?${qs}`, {
            headers: { Accept: 'application/json', Authorization: `Bearer ${refreshed.accessJwt}` },
          });
        }
      }
      if (!res.ok) throw new Error(`Bluesky search failed (${res.status})`);
      const json = await res.json();
      return (json.posts || []).map((p) => mapPost(p, minLikes)).filter(Boolean);
    }

    // Unauthenticated fallback attempt (Bluesky AppView commonly returns 403 without a session)
    for (const base of [BSKY_AUTH_SEARCH_FALLBACK, BSKY_PUBLIC_API]) {
      const res = await fetchImpl(`${base}/app.bsky.feed.searchPosts?${qs}`, {
        headers: { Accept: 'application/json' },
      });
      if (res.ok) {
        const json = await res.json();
        return (json.posts || []).map((p) => mapPost(p, minLikes)).filter(Boolean);
      }
      if (res.status !== 403 && res.status !== 401) {
        throw new Error(`Bluesky search failed (${res.status})`);
      }
    }
    throw new Error('Bluesky keyword search needs a free Handle + App Password in Settings (or switch to an actor handle like user.bsky.social)');
  }
  return [];
}
