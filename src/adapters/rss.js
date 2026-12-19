// Channel 3 Adapter: Community Hubs & RSS/Atom feeds (GBAtemp, Itch.io, YouTube RSS, CFW/Emulator blogs).
import {
  extractLinks,
  fetchWithTimeout,
  normalizeUrl,
  parseFeedXml,
  pickGithubRepo,
} from './utils.js';

export async function pollRss(source) {
  const cfg = source.config || {};
  let url = cfg.url;
  if (!url && cfg.youtube_channel_id) {
    url = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(cfg.youtube_channel_id)}`;
  }
  if (!url) return [];

  const res = await fetchWithTimeout(url, {
    headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
    timeoutMs: 15_000,
  });
  if (!res.ok) throw new Error(`RSS fetch failed (${res.status}) for ${url}`);
  const items = parseFeedXml(await res.text());
  const max = Number(cfg.max_items) || 20;

  return items.slice(0, max).map((it) => {
    const links = extractLinks(it.link, it.rawHtml, it.body);
    const gh = pickGithubRepo(it.link, links);
    return {
      external_id: `rss:${source.id}:${it.id}`,
      source_type: 'rss',
      canonical_url: gh ? `https://github.com/${gh}` : normalizeUrl(it.link),
      github_repo: gh,
      title: it.title,
      body: it.body,
      author: it.author || source.name,
      url: it.link,
      extracted_links: links,
      metrics: { feed: source.name, category: cfg.category || 'rss' },
      published_at: it.published_at,
    };
  }).filter((s) => s.canonical_url);
}
