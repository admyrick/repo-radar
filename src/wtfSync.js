// Tiered handhelds.wtf Supabase writer:
// - Stages newly discovered candidates into public.discovery_candidates (1-click review)
// - Promotes approved candidates into canonical catalog tables (emulators, custom_firmware,
//   cfw_apps, tools_utilities, ports_mods, gpu_drivers)
// - Auto-updates version metadata on already-listed catalog entries when verified releases land.
import { bool, db, getSetting, nowIso, num } from './db.js';
import { fetchWithTimeout, slugify } from './adapters/utils.js';

export const DIRECT_PROMOTE_TABLES = new Set([
  'emulators',
  'custom_firmware',
  'cfw_apps',
  'tools_utilities',
  'ports_mods',
  'gpu_drivers',
]);

export function isWtfConfigured() {
  return !!(getSetting('wtf_supabase_url') && getSetting('wtf_supabase_service_key'));
}

export function wtfAdminDraftsUrl() {
  const base = (getSetting('wtf_admin_url') || 'https://handhelds.wtf/admin').replace(/\/$/, '');
  return `${base}/inbox?tab=discovery`;
}

function restBase() {
  return getSetting('wtf_supabase_url').replace(/\/$/, '') + '/rest/v1';
}

export function buildSupabaseAuthHeaders(rawKey, extra = {}) {
  const key = String(rawKey || '').trim();
  if (key.startsWith('sb_publishable_')) {
    throw new Error('handhelds.wtf requires a Secret key (sb_secret_...) or legacy service_role JWT — not a publishable/anon key.');
  }
  const headers = {
    apikey: key,
    'Content-Type': 'application/json',
    ...extra,
  };
  // New Supabase sb_secret_... keys are opaque tokens (not JWTs) and fail with HTTP 401
  // if sent in Authorization: Bearer. Only send Bearer for legacy JWT service_role keys.
  if (key && !key.startsWith('sb_')) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

function authHeaders(extra = {}) {
  return buildSupabaseAuthHeaders(getSetting('wtf_supabase_service_key'), extra);
}

async function supaFetch(path, { method = 'GET', body, headers = {} } = {}) {
  if (!isWtfConfigured()) throw new Error('handhelds.wtf Supabase URL and Service Role Key are not configured.');
  const res = await fetchWithTimeout(`${restBase()}${path}`, {
    method,
    headers: authHeaders(headers),
    body: body !== undefined ? JSON.stringify(body) : undefined,
    timeoutMs: 15_000,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    const msg = (json && (json.message || json.error || json.details)) || text.slice(0, 200);
    throw new Error(`Supabase ${method} ${path} failed (${res.status}): ${msg}`);
  }
  return json;
}

/** Build a schema-accurate Insert row for handhelds.wtf's target catalog table. */
export function buildCatalogInsertRow(cluster) {
  const table = cluster.target_table;
  const p = cluster.enriched_payload || {};
  const name = String(p.name || cluster.title || 'Untitled').trim().slice(0, 140);
  const slug = slugify(p.slug || name) || `entry-${cluster.id}`;
  const description = String(p.description || cluster.summary || '').trim().slice(0, 1000) || null;
  const githubUrl = p.github_url || (cluster.github_repo ? `https://github.com/${cluster.github_repo}` : null);
  const downloadUrl = p.download_url || cluster.canonical_url || githubUrl;
  const version = p.version || null;
  const supportedOs = Array.isArray(p.supported_os) ? p.supported_os.filter(Boolean) : [];

  switch (table) {
    case 'emulators':
      return {
        name,
        slug,
        description,
        github_url: githubUrl,
        repo_url: githubUrl,
        download_url: downloadUrl,
        version,
        latest_version: version,
        supported_platforms: supportedOs.length ? supportedOs : null,
        is_active: true,
        ai_assisted: true,
      };
    case 'custom_firmware':
      return {
        name,
        slug,
        description,
        github_url: githubUrl,
        download_url: downloadUrl,
        version,
        supported_os: supportedOs.length ? supportedOs : ['Linux'],
        is_active: true,
        ai_assisted: true,
      };
    case 'cfw_apps':
      return {
        name,
        slug,
        description,
        category: p.category || null,
        github_url: githubUrl,
        download_url: downloadUrl,
        version,
        supported_os: supportedOs,
        is_active: true,
        ai_assisted: true,
      };
    case 'tools_utilities':
      return {
        name,
        slug,
        description,
        category: p.category || null,
        github_url: githubUrl,
        download_url: downloadUrl,
        version,
        supported_os: supportedOs,
        is_active: true,
        ai_assisted: true,
      };
    case 'ports_mods':
      return {
        name,
        slug,
        description,
        github_url: githubUrl,
        download_url: downloadUrl,
        port_type: p.port_type || 'port',
        supported_os: supportedOs.length ? supportedOs : ['Linux'],
        is_active: true,
        ai_assisted: true,
      };
    case 'gpu_drivers':
      return {
        name,
        slug,
        description,
        repo_url: githubUrl || downloadUrl,
        is_active: true,
      };
    default:
      return null;
  }
}

/** Map local cluster status to public.discovery_candidates status enum. */
function mapWtfStatus(localStatus) {
  if (localStatus === 'published') return 'published';
  if (localStatus === 'dismissed') return 'dismissed';
  if (localStatus === 'watching') return 'watching';
  if (localStatus === 'claimed_story') return 'claimed_story';
  return 'staged';
}

/** Stage or refresh a cluster inside handhelds.wtf public.discovery_candidates. */
export async function stageCandidateToWtf(cluster) {
  if (!isWtfConfigured()) return null;
  const signals = cluster.signals || [];
  const sourcesJson = signals.slice(0, 12).map((s) => ({
    source_type: s.source_type,
    title: s.title,
    url: s.url,
    author: s.author,
    published_at: s.published_at,
    metrics: s.metrics || {},
  }));

  const row = {
    canonical_url: cluster.canonical_url,
    github_repo: cluster.github_repo || null,
    target_table: cluster.target_table || 'story_only',
    cluster_id: String(cluster.id),
    title: cluster.title,
    summary: cluster.summary || null,
    sources_json: sourcesJson,
    catalog_score: cluster.catalog_score ?? null,
    story_score: cluster.story_score ?? null,
    enriched_payload: {
      ...(cluster.enriched_payload || {}),
      story_angle: cluster.story_angle || null,
      scoring_method: cluster.scoring_method || 'heuristic',
      scoring_reason: cluster.scoring_reason || null,
    },
    status: mapWtfStatus(cluster.status),
    discord_message_id: cluster.discord_catalog_msg_id || cluster.discord_story_msg_id || null,
    updated_at: nowIso(),
  };

  const rows = await supaFetch('/discovery_candidates?on_conflict=canonical_url', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: row,
  });
  const saved = Array.isArray(rows) ? rows[0] : rows;
  if (saved?.id) {
    db.prepare('UPDATE clusters SET wtf_candidate_id = ? WHERE id = ?').run(saved.id, cluster.id);
  }
  return saved;
}

/** Auto-stage eligible clusters after a discovery run if handhelds.wtf Supabase is connected. */
export async function autoStageClusters(clusters, log = () => {}) {
  if (!isWtfConfigured() || !clusters.length) return 0;
  const minScore = num('wtf_auto_stage_min_score') || 55;
  let staged = 0;
  for (const c of clusters) {
    if (c.status === 'dismissed' || c.status === 'published') continue;
    if ((c.catalog_score || 0) < minScore && (c.story_score || 0) < minScore) continue;
    try {
      await stageCandidateToWtf(c);
      staged++;
    } catch (e) {
      log(`handhelds.wtf stage failed for "${c.title}": ${e.message}`);
    }
  }
  if (staged) log(`Staged ${staged} candidates to handhelds.wtf discovery_candidates.`);
  return staged;
}

/**
 * Promote a cluster into its canonical handhelds.wtf catalog table (1-click Publish).
 * Ensures the candidate row exists first, inserts/upserts the catalog row, and marks
 * discovery_candidates.status = 'published' + promoted_entity_id.
 */
export async function publishCandidateToWtf(cluster) {
  if (!isWtfConfigured()) {
    throw new Error('Configure handhelds.wtf Supabase URL & Service Role Key in Settings first.');
  }

  // Always ensure the candidate exists in discovery_candidates
  const candidate = await stageCandidateToWtf(cluster);

  if (!DIRECT_PROMOTE_TABLES.has(cluster.target_table)) {
    return {
      mode: 'staged_only',
      candidate_id: candidate?.id || cluster.wtf_candidate_id || null,
      admin_url: wtfAdminDraftsUrl(),
      message: `Staged in handhelds.wtf Admin Inbox (${cluster.target_table} requires full editor review).`,
    };
  }

  const insertRow = buildCatalogInsertRow(cluster);
  const created = await supaFetch(`/${cluster.target_table}?on_conflict=slug`, {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: insertRow,
  });
  const entity = Array.isArray(created) ? created[0] : created;
  const promotedId = entity?.id || null;

  if (candidate?.id || cluster.wtf_candidate_id) {
    const cid = candidate?.id || cluster.wtf_candidate_id;
    await supaFetch(`/discovery_candidates?id=eq.${encodeURIComponent(cid)}`, {
      method: 'PATCH',
      body: {
        status: 'published',
        promoted_entity_id: promotedId,
        reviewed_at: nowIso(),
        updated_at: nowIso(),
      },
    });
  }

  return {
    mode: 'published',
    table: cluster.target_table,
    candidate_id: candidate?.id || cluster.wtf_candidate_id || null,
    promoted_entity_id: promotedId,
    slug: entity?.slug || insertRow.slug,
  };
}

/** Sync a triage status change back to discovery_candidates (best-effort). */
export async function syncCandidateStatusToWtf(cluster) {
  if (!isWtfConfigured() || !cluster.wtf_candidate_id) return;
  await supaFetch(`/discovery_candidates?id=eq.${encodeURIComponent(cluster.wtf_candidate_id)}`, {
    method: 'PATCH',
    body: {
      status: mapWtfStatus(cluster.status),
      reviewed_at: nowIso(),
      updated_at: nowIso(),
    },
  }).catch(() => {});
}

/**
 * Tiered auto-update: when an already-tracked GitHub repo publishes a new release,
 * check if it's already listed in handhelds.wtf and update its version automatically.
 */
export async function autoUpdateExistingRelease(fullName, releaseTag, publishedAt) {
  if (!isWtfConfigured() || !bool('wtf_auto_publish_verified_feeds') || !fullName || !releaseTag) {
    return null;
  }
  const ghUrl = `https://github.com/${String(fullName).toLowerCase()}`;
  const tables = [
    { table: 'emulators', col: 'github_url', patch: { version: releaseTag, latest_version: releaseTag, latest_release_at: publishedAt || nowIso(), version_checked_at: nowIso() } },
    { table: 'custom_firmware', col: 'github_url', patch: { version: releaseTag } },
    { table: 'cfw_apps', col: 'github_url', patch: { version: releaseTag } },
    { table: 'tools_utilities', col: 'github_url', patch: { version: releaseTag } },
  ];

  for (const t of tables) {
    try {
      const existing = await supaFetch(`/${t.table}?select=id,name,version&${t.col}=ilike.*${encodeURIComponent(fullName)}*&limit=1`);
      if (Array.isArray(existing) && existing[0]?.id) {
        if (existing[0].version === releaseTag) return null;
        await supaFetch(`/${t.table}?id=eq.${encodeURIComponent(existing[0].id)}`, {
          method: 'PATCH',
          body: { ...t.patch, updated_at: nowIso() },
        });
        return { table: t.table, id: existing[0].id, name: existing[0].name, version: releaseTag };
      }
    } catch {
      // Ignore individual table mismatch; continue checking next
    }
  }
  return null;
}

export async function testWtfConnection() {
  const rows = await supaFetch('/discovery_candidates?select=id&limit=1');
  return { ok: true, sample_count: Array.isArray(rows) ? rows.length : 0, admin_url: wtfAdminDraftsUrl() };
}
