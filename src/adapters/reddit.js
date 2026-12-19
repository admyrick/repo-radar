// Channel 2 Adapter: Reddit subreddit watcher (JSON API with automatic RSS fallback).
import {
  extractLinks,
  fetchWithTimeout,
  normalizeUrl,
  parseFeedXml,
  pickGithubRepo,
  safeIso,
} from './utils.js';

export async function pollReddit(source) {
  const cfg = source.config || {};
  const sub = String(cfg.subreddit || '').replace(/^r\//i, '').trim();
  if (!sub) return [];
  const sort = ['hot', 'new', 'rising', 'top'].includes(cfg.sort) ? cfg.sort : 'hot';
  const limit = Math.min(50, Math.max(5, Number(cfg.limit) || 25));
  const minScore = Number(cfg.min_score) || 0;

  // Try JSON endpoint first; fall back to public RSS if Reddit rate-limits/blocks JSON.
  const jsonUrl = `https://www.reddit.com/r/${encodeURIComponent(sub)}/${sort}.json?limit=${limit}&raw_json=1`;
  try {
    const res = await fetchWithTimeout(jsonUrl, {
      headers: { Accept: 'application/json' },
      timeoutMs: 12_000,
    });
    if (res.ok) {
      const json = await res.json();
      const children = json?.data?.children || [];
      return children
        .map((c) => c?.data)
        .filter((p) => p && !p.stickied && (p.score ?? 0) >= minScore)
        .map((p) => {
          const postUrl = `https://reddit.com${p.permalink}`;
          const targetUrl = p.is_self ? postUrl : (p.url_overridden_by_dest || p.url || postUrl);
          const links = extractLinks(targetUrl, p.selftext);
          const gh = pickGithubRepo(targetUrl, links);
          return {
            external_id: `reddit:${p.id}`,
            source_type: 'reddit',
            canonical_url: gh ? `https://github.com/${gh}` : normalizeUrl(targetUrl),
            github_repo: gh,
            title: p.title,
            body: (p.selftext || '').slice(0, 1200),
            author: p.author ? `u/${p.author}` : null,
            url: postUrl,
            extracted_links: links,
            metrics: {
              subreddit: sub,
              score: p.score || 0,
              comments: p.num_comments || 0,
              upvote_ratio: p.upvote_ratio || null,
              flair: p.link_flair_text || null,
            },
            published_at: safeIso(p.created_utc),
          };
        });
    }
  } catch {
    // Fall through to RSS
  }

  const rssUrl = `https://www.reddit.com/r/${encodeURIComponent(sub)}/${sort}/.rss?limit=${limit}`;
  const res = await fetchWithTimeout(rssUrl, { headers: { Accept: 'application/atom+xml, application/xml' } });
  if (!res.ok) throw new Error(`Reddit r/${sub} failed (${res.status})`);
  const items = parseFeedXml(await res.text());
  return items.slice(0, limit).map((it) => {
    const links = extractLinks(it.link, it.rawHtml, it.body);
    const gh = pickGithubRepo(it.link, links);
    return {
      external_id: `reddit:${it.id}`,
      source_type: 'reddit',
      canonical_url: gh ? `https://github.com/${gh}` : normalizeUrl(it.link),
      github_repo: gh,
      title: it.title,
      body: it.body,
      author: it.author,
      url: it.link,
      extracted_links: links,
      metrics: { subreddit: sub, via: 'rss' },
      published_at: it.published_at,
    };
  });
}
