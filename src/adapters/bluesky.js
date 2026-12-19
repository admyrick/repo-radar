// Channel 4a Adapter: Bluesky public AppView search & author feed (zero auth required).
import {
  extractLinks,
  fetchWithTimeout,
  normalizeUrl,
  pickGithubRepo,
  safeIso,
} from './utils.js';

const BSKY_API = 'https://public.api.bsky.app/xrpc';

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

export async function pollBluesky(source) {
  const cfg = source.config || {};
  const limit = Math.min(50, Math.max(5, Number(cfg.limit) || 25));
  const minLikes = Number(cfg.min_likes) || 0;

  if (cfg.actor) {
    const url = `${BSKY_API}/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(cfg.actor)}&limit=${limit}`;
    const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Bluesky author feed failed (${res.status})`);
    const json = await res.json();
    return (json.feed || []).map((f) => mapPost(f.post, minLikes)).filter(Boolean);
  }

  if (cfg.query) {
    const url = `${BSKY_API}/app.bsky.feed.searchPosts?q=${encodeURIComponent(cfg.query)}&sort=latest&limit=${limit}`;
    const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Bluesky search failed (${res.status})`);
    const json = await res.json();
    return (json.posts || []).map((p) => mapPost(p, minLikes)).filter(Boolean);
  }
  return [];
}
