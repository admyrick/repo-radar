// Thin GitHub client: REST search (with rate-limit pacing), GraphQL batches, README HTML.
import { getSetting } from './db.js';

const API = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const rate = { search: null, core: null, graphql: null };

function headers(extra = {}) {
  const h = {
    'User-Agent': 'repo-radar',
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra,
  };
  const token = getSetting('github_token');
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

export const hasToken = () => !!getSetting('github_token');

function recordRate(res, bucket) {
  const remaining = res.headers.get('x-ratelimit-remaining');
  const reset = res.headers.get('x-ratelimit-reset');
  const limit = res.headers.get('x-ratelimit-limit');
  if (remaining != null) {
    rate[bucket] = {
      remaining: Number(remaining),
      limit: Number(limit),
      reset_at: reset ? new Date(Number(reset) * 1000).toISOString() : null,
    };
  }
}

async function request(url, { method = 'GET', body, bucket = 'core', accept, attempt = 0, interactive = false } = {}) {
  const res = await fetch(url, {
    method,
    headers: headers(accept ? { Accept: accept } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  recordRate(res, bucket);

  if ((res.status === 403 || res.status === 429) && interactive) {
    const reset = rate[bucket]?.reset_at;
    throw new Error(`GitHub rate limit reached${reset ? `, resets ${new Date(reset).toLocaleTimeString()}` : ''}${hasToken() ? '' : '. Add a token in Settings for a higher limit'}`);
  }
  if ((res.status === 403 || res.status === 429) && attempt < 3) {
    // Primary or secondary rate limit: wait for the reset (capped) and retry.
    const retryAfter = Number(res.headers.get('retry-after'));
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    let waitMs = retryAfter ? retryAfter * 1000 : reset ? reset * 1000 - Date.now() + 1000 : 60_000;
    waitMs = Math.min(Math.max(waitMs, 5_000), 5 * 60_000);
    await sleep(waitMs);
    return request(url, { method, body, bucket, accept, attempt: attempt + 1 });
  }
  if (res.status >= 500 && attempt < 2) {
    await sleep(3000 * (attempt + 1));
    return request(url, { method, body, bucket, accept, attempt: attempt + 1 });
  }
  return res;
}

let lastSearchAt = 0;
/** Search repositories. Paces itself to stay under the search limit (30/min with a token, 10/min without). */
export async function searchRepos(q, { page = 1, perPage = 100, sort = 'updated' } = {}) {
  const gap = hasToken() ? 2200 : 6500;
  const wait = lastSearchAt + gap - Date.now();
  if (wait > 0) await sleep(wait);
  lastSearchAt = Date.now();

  const url = `${API}/search/repositories?q=${encodeURIComponent(q)}&sort=${sort}&order=desc&per_page=${perPage}&page=${page}`;
  const res = await request(url, { bucket: 'search' });
  if (res.status === 422) {
    const j = await res.json().catch(() => ({}));
    throw new Error(`GitHub rejected query "${q}": ${j.errors?.[0]?.message || j.message || '422'}`);
  }
  if (!res.ok) throw new Error(`Search failed (${res.status}) for "${q}": ${(await res.text()).slice(0, 200)}`);
  return res.json(); // { total_count, incomplete_results, items }
}

/** Run a GraphQL query. Requires a token. Returns { data, errors }. */
export async function graphql(query) {
  if (!hasToken()) throw new Error('GraphQL needs a GitHub token');
  const res = await request(`${API}/graphql`, { method: 'POST', body: { query }, bucket: 'graphql' });
  if (!res.ok) throw new Error(`GraphQL failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  if (json.data?.rateLimit) {
    rate.graphql = { remaining: json.data.rateLimit.remaining, limit: json.data.rateLimit.limit, reset_at: json.data.rateLimit.resetAt };
  }
  return json;
}

/** One repository via REST (used for "add repo manually"). */
export async function getRepo(fullName) {
  const res = await request(`${API}/repos/${fullName}`, { interactive: true });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Repo lookup failed (${res.status})`);
  return res.json();
}

/** README rendered to HTML by GitHub (already sanitized by GitHub). */
export async function readmeHtml(fullName) {
  const res = await request(`${API}/repos/${fullName}/readme`, { accept: 'application/vnd.github.html+json', interactive: true });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`README fetch failed (${res.status})`);
  return res.text();
}

export async function rateLimitStatus() {
  try {
    const res = await request(`${API}/rate_limit`);
    if (!res.ok) return rate;
    const j = await res.json();
    const pick = (r) => r && { remaining: r.remaining, limit: r.limit, reset_at: new Date(r.reset * 1000).toISOString() };
    rate.core = pick(j.resources?.core);
    rate.search = pick(j.resources?.search);
    if (j.resources?.graphql) rate.graphql = pick(j.resources.graphql);
  } catch { /* keep last known */ }
  return rate;
}
