// Channel 4b Adapter: Mastodon public hashtag timelines & account RSS/API.
import {
  extractLinks,
  fetchWithTimeout,
  normalizeUrl,
  pickGithubRepo,
  safeIso,
  stripHtml,
} from './utils.js';

export async function pollMastodon(source) {
  const cfg = source.config || {};
  const instance = String(cfg.instance || 'https://fosstodon.org').replace(/\/$/, '');
  const tag = String(cfg.tag || '').replace(/^#/, '').trim();
  const limit = Math.min(40, Math.max(5, Number(cfg.limit) || 20));
  if (!tag) return [];

  const url = `${instance}/api/v1/timelines/tag/${encodeURIComponent(tag)}?limit=${limit}`;
  const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Mastodon ${instance} #${tag} failed (${res.status})`);
  const statuses = await res.json();
  if (!Array.isArray(statuses)) return [];

  return statuses
    .filter((st) => st && !st.reblog)
    .map((st) => {
      const text = stripHtml(st.content || '');
      const cardUrl = st.card?.url || '';
      const links = extractLinks(cardUrl, st.content);
      const gh = pickGithubRepo(cardUrl, links);
      const postUrl = st.url || st.uri;
      return {
        external_id: `mastodon:${instance}:${st.id}`,
        source_type: 'mastodon',
        canonical_url: gh ? `https://github.com/${gh}` : normalizeUrl(cardUrl || postUrl),
        github_repo: gh,
        title: st.card?.title || text.slice(0, 140) || `Mastodon #${tag} post`,
        body: text.slice(0, 1000),
        author: st.account?.acct ? `@${st.account.acct}` : null,
        url: postUrl,
        extracted_links: links,
        metrics: {
          favourites: st.favourites_count || 0,
          reblogs: st.reblogs_count || 0,
          replies: st.replies_count || 0,
          instance,
          tag,
        },
        published_at: safeIso(st.created_at),
      };
    });
}
