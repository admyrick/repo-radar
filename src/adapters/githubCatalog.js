// Channel 1 Adapter: Structured Catalogs (PortMaster ports.json, Obtainium packs, Awesome lists)
// plus a helper converting repo-radar's own GitHub discoveries into normalized SignalItems.
import {
  extractGithubRepo,
  extractLinks,
  fetchWithTimeout,
  normalizeUrl,
  safeIso,
} from './utils.js';

/** Convert a GitHub repo row from repo-radar's repos table into a SignalItem. */
export function repoToSignal(repo, { reason = 'github_discovery', starGain = 0 } = {}) {
  const topics = Array.isArray(repo.topics) ? repo.topics : [];
  const extracted = extractLinks(repo.homepage, repo.description);
  return {
    external_id: `gh:${repo.id}:${reason === 'star_spike' ? 'spike' : 'repo'}`,
    source_type: 'github',
    canonical_url: `https://github.com/${String(repo.full_name).toLowerCase()}`,
    github_repo: String(repo.full_name).toLowerCase(),
    title: repo.full_name,
    body: [repo.description, topics.length ? `Topics: ${topics.join(', ')}` : ''].filter(Boolean).join('\n'),
    author: repo.owner,
    url: repo.html_url,
    extracted_links: extracted,
    metrics: {
      stars: repo.stars || 0,
      forks: repo.forks || 0,
      star_gain: starGain || 0,
      language: repo.language || null,
      topics,
      source: repo.source || 'new',
      latest_release_tag: repo.latest_release_tag || null,
    },
    published_at: safeIso(repo.gh_created_at || repo.first_seen_at),
    raw_meta: {
      repo_id: repo.id,
      homepage: repo.homepage || null,
      license: repo.license || null,
      topics,
      language: repo.language || null,
      latest_release_tag: repo.latest_release_tag || null,
    },
  };
}

/** Poll PortMaster ports.json, Obtainium JSON export, or Markdown awesome-list. */
export async function pollGithubCatalog(source) {
  const cfg = source.config || {};
  const kind = cfg.kind || 'portmaster';
  const url = cfg.url;
  if (!url) return [];

  const res = await fetchWithTimeout(url, { timeoutMs: 20_000 });
  if (!res.ok) throw new Error(`Catalog fetch failed (${res.status}) for ${url}`);

  if (kind === 'portmaster') {
    const json = await res.json();
    const entries = Object.entries(json?.ports || json || {})
      .map(([key, p]) => ({ key, ...p }))
      .filter((p) => p && (p.attr?.title || p.title || p.name));

    // Sort newest added first
    entries.sort((a, b) => Date.parse(b.source?.date_added || 0) - Date.parse(a.source?.date_added || 0));
    const max = Number(cfg.max_items) || 40;
    return entries.slice(0, max).map((p) => {
      const title = p.attr?.title || p.title || p.name;
      const desc = p.attr?.desc || p.description || '';
      const slug = String(p.name || p.key || '').replace(/\.zip$/i, '');
      const portUrl = `https://portmaster.games/detail.html?name=${encodeURIComponent(slug)}`;
      const links = extractLinks(desc, p.attr?.inst, p.source?.repo);
      const gh = extractGithubRepo(p.source?.repo || '') || links.map(extractGithubRepo).find(Boolean) || null;
      return {
        external_id: `portmaster:${slug}`,
        source_type: 'github_catalog',
        canonical_url: normalizeUrl(portUrl),
        github_repo: gh,
        title: `${title} (PortMaster)`,
        body: [
          desc,
          p.attr?.genres?.length ? `Genres: ${p.attr.genres.join(', ')}` : '',
          p.attr?.rtr ? 'Ready to Run' : 'Requires retail game files',
        ].filter(Boolean).join('\n'),
        author: Array.isArray(p.attr?.porter) ? p.attr.porter.join(', ') : (p.attr?.porter || 'PortMaster'),
        url: portUrl,
        extracted_links: links,
        metrics: {
          ready_to_run: !!p.attr?.rtr,
          genres: p.attr?.genres || [],
          reqs: p.attr?.reqs || [],
          runtime: p.attr?.runtime || null,
        },
        published_at: safeIso(p.source?.date_added || p.source?.date_updated),
        verified_feed: true,
        hint_target_table: 'portmaster_games',
        raw_meta: {
          portmaster_slug: slug,
          ready_to_run: !!p.attr?.rtr,
          genres: p.attr?.genres || [],
          reqs: p.attr?.reqs || [],
          porter: p.attr?.porter || [],
        },
      };
    });
  }

  if (kind === 'obtainium') {
    const json = await res.json();
    const apps = Array.isArray(json) ? json : (json.apps || json.entries || []);
    const max = Number(cfg.max_items) || 50;
    return apps.slice(0, max).map((app) => {
      const appUrl = normalizeUrl(app.url || app.repo_url || '');
      const gh = extractGithubRepo(appUrl);
      const name = app.name || app.id || gh || appUrl;
      return {
        external_id: `obtainium:${gh || appUrl}`,
        source_type: 'github_catalog',
        canonical_url: gh ? `https://github.com/${gh}` : appUrl,
        github_repo: gh,
        title: name,
        body: app.description || `Listed in Obtainium pack: ${source.name}`,
        author: app.author || null,
        url: appUrl,
        extracted_links: [appUrl].filter(Boolean),
        metrics: { obtainium_pack: source.name },
        published_at: safeIso(app.updated_at),
        verified_feed: true,
        raw_meta: { obtainium_url: appUrl, categories: app.categories || [] },
      };
    }).filter((s) => s.canonical_url);
  }

  // Markdown awesome-list fallback: extract GitHub links with nearby descriptions
  const text = await res.text();
  const lines = text.split('\n');
  const max = Number(cfg.max_items) || 40;
  const out = [];
  for (const line of lines) {
    const m = line.match(/\[([^\]]+)\]\((https?:\/\/github\.com\/[^\s)]+)\)(?:\s*[-–:]\s*(.+))?/i);
    if (!m) continue;
    const gh = extractGithubRepo(m[2]);
    if (!gh) continue;
    out.push({
      external_id: `awesome:${source.id}:${gh}`,
      source_type: 'github_catalog',
      canonical_url: `https://github.com/${gh}`,
      github_repo: gh,
      title: m[1].trim(),
      body: (m[3] || '').trim(),
      author: null,
      url: `https://github.com/${gh}`,
      extracted_links: [`https://github.com/${gh}`],
      metrics: { catalog: source.name },
      published_at: safeIso(),
    });
    if (out.length >= max) break;
  }
  return out;
}
