// Channel 5 Adapter: X / Twitter (supports official API v2 Bearer Token OR RSS bridge fallback).
import { getSetting } from '../db.js';
import {
  extractLinks,
  fetchWithTimeout,
  normalizeUrl,
  parseFeedXml,
  pickGithubRepo,
  safeIso,
} from './utils.js';

export async function pollX(source) {
  const cfg = source.config || {};
  const bearer = getSetting('x_bearer_token');
  const bridge = getSetting('x_rss_bridge_url').replace(/\/$/, '');
  const limit = Math.min(50, Math.max(10, Number(cfg.limit) || 20));

  // Mode 1: Official X API v2 recent search
  if (bearer && cfg.query) {
    const url = `https://api.x.com/2/tweets/search/recent?query=${encodeURIComponent(cfg.query)}&max_results=${limit}&tweet.fields=created_at,public_metrics,entities,author_id&expansions=author_id&user.fields=username`;
    const res = await fetchWithTimeout(url, {
      headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`X API v2 failed (${res.status}): ${(await res.text()).slice(0, 160)}`);
    const json = await res.json();
    const users = new Map((json.includes?.users || []).map((u) => [u.id, u.username]));
    return (json.data || []).map((tw) => {
      const username = users.get(tw.author_id) || 'x';
      const tweetUrl = `https://x.com/${username}/status/${tw.id}`;
      const entityUrls = (tw.entities?.urls || []).map((u) => u.expanded_url || u.url).filter(Boolean);
      const links = extractLinks(...entityUrls, tw.text);
      const gh = pickGithubRepo(entityUrls[0], links);
      return {
        external_id: `x:${tw.id}`,
        source_type: 'x',
        canonical_url: gh ? `https://github.com/${gh}` : normalizeUrl(entityUrls[0] || tweetUrl),
        github_repo: gh,
        title: tw.text.split('\n')[0].slice(0, 140),
        body: tw.text,
        author: `@${username}`,
        url: tweetUrl,
        extracted_links: links,
        metrics: {
          likes: tw.public_metrics?.like_count || 0,
          reposts: tw.public_metrics?.retweet_count || 0,
          replies: tw.public_metrics?.reply_count || 0,
        },
        published_at: safeIso(tw.created_at),
      };
    });
  }

  // Mode 2: Configurable RSS bridge (e.g. RSSHub / Nitter) for curated dev/OEM handles
  if (bridge && Array.isArray(cfg.handles) && cfg.handles.length > 0) {
    const out = [];
    for (const rawHandle of cfg.handles.slice(0, 10)) {
      const handle = String(rawHandle).replace(/^@/, '').trim();
      if (!handle) continue;
      const url = `${bridge}/${encodeURIComponent(handle)}`;
      try {
        const res = await fetchWithTimeout(url, { headers: { Accept: 'application/rss+xml, application/xml' } });
        if (!res.ok) continue;
        const items = parseFeedXml(await res.text()).slice(0, 10);
        for (const it of items) {
          const links = extractLinks(it.link, it.rawHtml, it.body);
          const gh = pickGithubRepo(it.link, links);
          out.push({
            external_id: `x:${handle}:${it.id}`,
            source_type: 'x',
            canonical_url: gh ? `https://github.com/${gh}` : normalizeUrl(it.link),
            github_repo: gh,
            title: it.title,
            body: it.body,
            author: `@${handle}`,
            url: it.link,
            extracted_links: links,
            metrics: { via: 'rss_bridge' },
            published_at: it.published_at,
          });
        }
      } catch {
        // Isolate per-handle failure
      }
    }
    return out;
  }

  // Unconfigured: cleanly skip without failing the poll cycle
  return [];
}
