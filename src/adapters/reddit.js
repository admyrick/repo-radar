// Channel 2 Adapter: Reddit subreddit watcher.
// Reddit retired public .rss feeds (404) and blocked unauthenticated .json (403/429) in late 2026.
// Tier 1: Arctic Shift public API (free, zero-auth, full subreddit post data).
// Tier 2: Google News RSS scoped to site:reddit.com/r/<sub> (resilient fallback).
import {
  extractLinks,
  fetchWithTimeout,
  normalizeUrl,
  parseFeedXml,
  pickGithubRepo,
  safeIso,
} from './utils.js';

const ARCTIC_SHIFT_BASE = 'https://arctic-shift.photon-reddit.com/api/posts/search';
const MIN_REQUEST_SPACING_MS = 650;
let lastRequestAt = 0;

function mapRedditPost(p, sub, via) {
  const permalink = p.permalink
    ? (String(p.permalink).startsWith('http') ? p.permalink : `https://reddit.com${p.permalink}`)
    : `https://reddit.com/r/${sub}/comments/${p.id}/`;
  const targetUrl = p.is_self ? permalink : (p.url_overridden_by_dest || p.url || permalink);
  const links = extractLinks(targetUrl, p.selftext);
  const gh = pickGithubRepo(targetUrl, links);
  return {
    external_id: `reddit:${p.id}`,
    source_type: 'reddit',
    canonical_url: gh ? `https://github.com/${gh}` : normalizeUrl(targetUrl),
    github_repo: gh,
    title: p.title,
    body: (p.selftext || '').slice(0, 1200),
    author: p.author && p.author !== '[deleted]' ? `u/${p.author}` : null,
    url: permalink,
    extracted_links: links,
    metrics: {
      subreddit: sub,
      score: p.score || 0,
      comments: p.num_comments || 0,
      upvote_ratio: p.upvote_ratio || null,
      flair: p.link_flair_text || null,
      via,
    },
    published_at: safeIso(p.created_utc),
  };
}

export async function pollReddit(source, { fetchImpl = fetchWithTimeout, skipDelay = false } = {}) {
  const cfg = source.config || {};
  const sub = String(cfg.subreddit || '').replace(/^r\//i, '').trim();
  if (!sub) return [];
  const limit = Math.min(50, Math.max(5, Number(cfg.limit) || 25));
  const minScore = Number(cfg.min_score) || 0;

  if (!skipDelay) {
    const wait = MIN_REQUEST_SPACING_MS - (Date.now() - lastRequestAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestAt = Date.now();
  }

  let primaryError = null;

  // Tier 1: Arctic Shift public API (free, zero auth, full post bodies/links)
  try {
    const qs = new URLSearchParams({
      subreddit: sub,
      sort: 'desc',
      limit: String(limit),
    });
    const res = await fetchImpl(`${ARCTIC_SHIFT_BASE}?${qs.toString()}`, {
      headers: { Accept: 'application/json' },
      timeoutMs: 15_000,
    });
    if (res.ok) {
      const json = await res.json();
      const posts = Array.isArray(json?.data) ? json.data : [];
      if (posts.length > 0) {
        return posts
          .filter((p) => {
            if (!p || !p.id || !p.title || p.stickied) return false;
            if (p.removed_by_category || p.selftext === '[removed]' || p.selftext === '[deleted]') return false;
            // Arctic Shift often archives brand-new posts at score=1 before score updates;
            // only apply minScore once a post has a real synced score (> 1).
            const score = Number(p.score ?? 1);
            if (minScore > 1 && score > 1 && score < minScore) return false;
            return true;
          })
          .map((p) => mapRedditPost(p, sub, 'arctic_shift'));
      }
    } else {
      primaryError = `Arctic Shift HTTP ${res.status}`;
    }
  } catch (err) {
    primaryError = err.message || String(err);
  }

  // Tier 2: Google News RSS scoped to the subreddit (always-on fallback)
  const gnewsUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(`site:reddit.com/r/${sub} when:3d`)}&hl=en-US&gl=US&ceid=US:en`;
  const res = await fetchImpl(gnewsUrl, {
    headers: { Accept: 'application/rss+xml, application/xml, text/xml' },
    timeoutMs: 15_000,
  });
  if (!res.ok) {
    throw new Error(`Reddit r/${sub} failed (${primaryError || 'no data'}; fallback HTTP ${res.status})`);
  }
  const items = parseFeedXml(await res.text());
  return items.slice(0, limit).map((it) => {
    const links = extractLinks(it.link, it.rawHtml, it.body);
    const gh = pickGithubRepo(it.link, links);
    return {
      external_id: `reddit:gnews:${sub}:${it.id}`,
      source_type: 'reddit',
      canonical_url: gh ? `https://github.com/${gh}` : normalizeUrl(it.link),
      github_repo: gh,
      title: it.title.replace(/\s*-\s*Reddit\s*$/i, ''),
      body: it.body,
      author: it.author || `r/${sub}`,
      url: it.link,
      extracted_links: links,
      metrics: { subreddit: sub, via: 'google_news_rss' },
      published_at: it.published_at,
    };
  });
}
