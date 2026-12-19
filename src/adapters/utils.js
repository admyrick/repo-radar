// Shared helpers for pluggable discovery adapters: URL normalization, link extraction,
// GitHub repo parsing, safe fetch with timeout, and lightweight RSS/Atom XML parsing.

const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'fbclid', 'gclid', 'ref', 'ref_src', 'ref_url', 's', 't', 'si', 'feature',
]);

const NON_REPO_GH_ROOTS = new Set([
  'topics', 'search', 'trending', 'explore', 'marketplace', 'sponsors', 'orgs',
  'settings', 'notifications', 'issues', 'pulls', 'features', 'about', 'pricing',
  'login', 'signup', 'enterprise', 'collections', 'events', 'blog',
]);

export function decodeEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}

export function stripHtml(html) {
  if (!html) return '';
  return decodeEntities(String(html))
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalize a URL: force https, lowercase host, drop tracking params and trailing slash. */
export function normalizeUrl(raw) {
  if (!raw) return '';
  try {
    const u = new URL(String(raw).trim());
    if (u.protocol === 'http:') u.protocol = 'https:';
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(k.toLowerCase()) || k.toLowerCase().startsWith('utm_')) {
        u.searchParams.delete(k);
      }
    }
    if (u.hostname === 'github.com') {
      const gh = extractGithubRepo(u.toString());
      if (gh) return `https://github.com/${gh}`;
    }
    let out = u.toString();
    if (out.endsWith('/') && u.pathname !== '/') out = out.slice(0, -1);
    return out;
  } catch {
    return String(raw).trim();
  }
}

/** Extract canonical lowercase `owner/repo` from a GitHub URL or text, or null. */
export function extractGithubRepo(input) {
  if (!input) return null;
  const m = String(input).match(/https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i);
  if (!m) return null;
  const owner = m[1].toLowerCase();
  const repo = m[2].replace(/\.git$/i, '').replace(/[),.;:!?]+$/, '').toLowerCase();
  if (!owner || !repo || NON_REPO_GH_ROOTS.has(owner)) return null;
  return `${owner}/${repo}`;
}

/** Extract all unique http(s) URLs from text/HTML/markdown. */
export function extractLinks(...parts) {
  const seen = new Set();
  const text = parts.filter(Boolean).join('\n');
  const matches = text.match(/https?:\/\/[^\s<>"'`)\]]+/gi) || [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?)]+$/, '');
    const norm = normalizeUrl(cleaned);
    if (norm && !norm.includes('redd.it/') && !norm.includes('i.imgur.com')) {
      seen.add(norm);
    }
  }
  return [...seen].slice(0, 20);
}

/** Pick the strongest project GitHub repo from a URL and list of extracted links. */
export function pickGithubRepo(url, links = []) {
  const direct = extractGithubRepo(url);
  if (direct) return direct;
  for (const link of links) {
    const gh = extractGithubRepo(link);
    if (gh) return gh;
  }
  return null;
}

export function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

export function safeIso(dateLike) {
  if (!dateLike) return new Date().toISOString();
  const t = typeof dateLike === 'number'
    ? (dateLike < 1e12 ? dateLike * 1000 : dateLike)
    : Date.parse(String(dateLike));
  return Number.isFinite(t) ? new Date(t).toISOString() : new Date().toISOString();
}

export async function fetchWithTimeout(url, { headers = {}, timeoutMs = 15_000, method = 'GET', body } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method,
      headers: {
        'User-Agent': 'repo-radar/2.0 (+https://handhelds.wtf)',
        ...headers,
      },
      body,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Zero-dependency RSS 2.0 & Atom 1.0 feed parser. */
export function parseFeedXml(xml) {
  if (!xml) return [];
  const items = [];
  const tagVal = (block, tag) => {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const m = block.match(re);
    return m ? decodeEntities(m[1].trim()) : '';
  };

  // RSS 2.0 <item>
  const rssMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of rssMatches) {
    const title = stripHtml(tagVal(block, 'title'));
    const link = tagVal(block, 'link').trim() || (block.match(/<guid[^>]*>(https?:\/\/[^<]+)<\/guid>/i)?.[1] || '').trim();
    const guid = tagVal(block, 'guid') || link || title;
    const desc = tagVal(block, 'content:encoded') || tagVal(block, 'description');
    const pubDate = tagVal(block, 'pubDate') || tagVal(block, 'dc:date');
    const author = stripHtml(tagVal(block, 'dc:creator') || tagVal(block, 'author'));
    if (!title && !link) continue;
    items.push({
      id: guid,
      title: title || link,
      link,
      body: stripHtml(desc).slice(0, 1200),
      rawHtml: desc,
      author: author || null,
      published_at: safeIso(pubDate),
    });
  }

  // Atom <entry> (including YouTube & Reddit RSS)
  if (items.length === 0) {
    const atomMatches = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
    for (const block of atomMatches) {
      const title = stripHtml(tagVal(block, 'title'));
      const hrefMatch = block.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)
        || block.match(/<link\b[^>]*href=["']([^"']+)["']/i);
      const link = hrefMatch ? decodeEntities(hrefMatch[1]) : '';
      const id = tagVal(block, 'id') || link || title;
      const content = tagVal(block, 'content') || tagVal(block, 'summary') || tagVal(block, 'media:description');
      const published = tagVal(block, 'published') || tagVal(block, 'updated');
      const authorBlock = block.match(/<author\b[\s\S]*?<\/author>/i)?.[0] || '';
      const author = stripHtml(tagVal(authorBlock, 'name')) || null;
      if (!title && !link) continue;
      items.push({
        id,
        title: title || link,
        link,
        body: stripHtml(content).slice(0, 1200),
        rawHtml: content,
        author,
        published_at: safeIso(published),
      });
    }
  }
  return items;
}
