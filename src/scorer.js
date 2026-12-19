// Dual-axis cluster scorer: scores every cross-source cluster for
// (1) handhelds.wtf Catalog Fit + target_table + pre-enriched metadata, and
// (2) retrohandhelds.gg Editorial Story Newsworthiness + pitch angle.
// Provider-agnostic LLM adapter (Gemini Flash default, OpenAI-compatible, Anthropic)
// with a deterministic heuristic fallback when no API key is configured.
import { getSetting, num } from './db.js';
import { fetchWithTimeout, slugify } from './adapters/utils.js';

export const TARGET_TABLES = [
  'emulators',
  'custom_firmware',
  'cfw_apps',
  'cfw_themes',
  'tools_utilities',
  'ports_mods',
  'portmaster_games',
  'gpu_drivers',
  'devices',
  'story_only',
];

const clampScore = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));

function detectSupportedOs(text) {
  const s = text.toLowerCase();
  const os = new Set();
  if (/\b(android|apk|obtainium|play store|odin|retroid pocket|rp4|rp5)\b/.test(s)) os.add('Android');
  if (/\b(linux|portmaster|muos|knulli|rocknix|arkos|batocera|amberelec|jelos|minui|nextui|onionos|spruceos|trimui|miyoo|rg35xx|arm64)\b/.test(s)) os.add('Linux');
  if (/\b(windows|win64|exe|handheld pc|rog ally|legion go|winlator)\b/.test(s)) os.add('Windows');
  if (/\b(steamos|steam deck|bazzite|decky)\b/.test(s)) os.add('SteamOS');
  return [...os];
}

function inferTargetTable(text, signals, primaryTitle = '') {
  const hinted = signals.find((s) => s.hint_target_table && TARGET_TABLES.includes(s.hint_target_table));
  if (hinted) return hinted.hint_target_table;

  const s = text.toLowerCase();
  const titleLower = String(primaryTitle || '').toLowerCase();
  const isDriverProject = /\b(turnip|freedreno|adreno\s*tools|adreno\s*driver|vulkan\s*driver|qualcomm\s*driver|mesa\s*turnip|gpu\s*driver)\b/.test(titleLower)
    || (/\b(turnip|freedreno|adreno\s*driver|vulkan\s*driver|qualcomm\s*driver|mesa\s*turnip|gpu\s*driver)\b/.test(s)
      && !/\b(emulator|emulation|switch emulator|ps2 emulator|3ds emulator|dolphin|azahar|eden|citron|sudachi|winlator|vita3k|shadps4)\b/.test(titleLower)
      && !/\b(open source .* emulator|emulator for android)\b/.test(s));

  if (isDriverProject) {
    return 'gpu_drivers';
  }
  if (/\b(portmaster)\b/.test(s) && /\b(ready to run|port|game|release|added)\b/.test(s)) {
    return 'portmaster_games';
  }
  if (/\b(custom firmware|cfw|muos|knulli|rocknix|arkos|minui|nextui|onionos|onion os|gammaos|spruceos|crossmix|amberelec|batocera|jelos|bazzite)\b/.test(s)
    && !/\b(theme|icon pack|boot\s*logo|wallpaper)\b/.test(s)) {
    return 'custom_firmware';
  }
  if (/\b(theme|icon pack|boot\s*logo|es-de theme|muos theme|onion theme)\b/.test(s)) {
    return 'cfw_themes';
  }
  if (/\b(recomp|decomp|decompilation|recompilation|native port|rom\s*hack|ship of harkinian|pc port|handheld port|mod\b)\b/.test(s)) {
    return 'ports_mods';
  }
  if (/\b(emulator|libretro|retroarch|dolphin|pcsx2|aethersx2|nethersx2|azahar|citra|lime3ds|eden|citron|sudachi|yuzu|ryujinx|vita3k|shadps4|winlator|ppsspp|duckstation|flycast|melonds|rpcs3|cemu|xenia|scummvm)\b/.test(s)) {
    return 'emulators';
  }
  if (/\b(launcher|frontend|emulationstation|es-de|daijisho|pegasus|beacon|obtainium|syncthing|retroachievements|cfw app)\b/.test(s)) {
    return 'cfw_apps';
  }
  if (/\b(decky|handheld companion|scraper|rom manager|bios|utility|tool|converter|patcher|manager|syncer|backup|cli)\b/.test(s)) {
    return 'tools_utilities';
  }
  if (/\b(anbernic|retroid|ayn odin|ayn thor|ayaneo|miyoo|trimui|powkiddy|gpd win|rog ally|legion go|steam deck|magicx|mangmi|handheld)\b/.test(s)
    && /\b(leak|announced|reveal|pre-?order|specs|pricing|launch|release|review|teardown|prototype)\b/.test(s)) {
    return 'devices';
  }
  return 'story_only';
}

function cleanProjectName(cluster, signals) {
  if (cluster.github_repo) {
    const repoPart = cluster.github_repo.split('/')[1] || cluster.title;
    return repoPart.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return String(cluster.title || signals[0]?.title || 'Untitled').replace(/\s*\(PortMaster\)\s*$/i, '').slice(0, 120);
}

/** Compute routing bucket and priority from dual scores and configured thresholds. */
export function computeRouting(catalogScore, storyScore, targetTable, sourceTypes = []) {
  const high = num('discord_high_score_threshold') || 78;
  const med = num('discord_medium_score_threshold') || 55;
  const isCatalogFit = targetTable !== 'story_only' && catalogScore >= med;
  const isStoryFit = storyScore >= med;

  let route = 'none';
  if (isCatalogFit && isStoryFit) route = 'both';
  else if (isCatalogFit) route = 'catalog_draft';
  else if (isStoryFit) route = 'story_pitch';
  else if (catalogScore >= 40 || storyScore >= 40) route = 'watch';

  const peak = Math.max(catalogScore, storyScore);
  const multiBoost = new Set(sourceTypes).size >= 2 && peak >= med;
  const priority = (peak >= high || (multiBoost && peak >= high - 8))
    ? 'high'
    : (peak >= med ? 'medium' : 'low');

  return { route, priority };
}

/** Deterministic zero-cost heuristic scorer & metadata enricher (always available). */
export function scoreClusterHeuristic(cluster, signals = []) {
  const combinedText = [
    cluster.title,
    cluster.summary,
    cluster.github_repo,
    ...signals.map((s) => `${s.title || ''} ${s.body || ''}`),
  ].filter(Boolean).join('\n');

  const targetTable = inferTargetTable(combinedText, signals, `${cluster.title || ''} ${cluster.github_repo || ''}`);
  const sourceTypes = [...new Set(signals.map((s) => s.source_type))];
  const hasGithub = !!cluster.github_repo;
  const verifiedFeed = signals.some((s) => s.verified_feed || s.source_type === 'github_catalog');

  // Aggregate engagement metrics across signals
  let maxStars = 0;
  let maxStarGain = 0;
  let maxRedditScore = 0;
  let maxSocialLikes = 0;
  let latestVersion = null;
  let readyToRun = false;

  for (const sig of signals) {
    const m = sig.metrics || (sig.metrics_json ? safeParse(sig.metrics_json, {}) : {});
    if (m.stars > maxStars) maxStars = m.stars;
    if (m.star_gain > maxStarGain) maxStarGain = m.star_gain;
    if (m.score > maxRedditScore) maxRedditScore = m.score;
    if ((m.likes || m.favourites || 0) > maxSocialLikes) maxSocialLikes = m.likes || m.favourites || 0;
    if (m.latest_release_tag && !latestVersion) latestVersion = m.latest_release_tag;
    if (m.ready_to_run) readyToRun = true;
  }

  // ---- Catalog fit score ----
  let catalogScore = targetTable === 'story_only' ? 18 : 48;
  if (hasGithub) catalogScore += 18;
  if (verifiedFeed) catalogScore += 22;
  if (maxStars >= 20) catalogScore += 8;
  if (maxStars >= 150) catalogScore += 8;
  if (latestVersion) catalogScore += 6;
  if (sourceTypes.length >= 2) catalogScore += 10;
  if (sourceTypes.length >= 3) catalogScore += 8;
  if (/\b(question|help me|what should i buy|recommend me|shipping time|meme|collection photo)\b/i.test(combinedText) && !hasGithub) {
    catalogScore -= 30;
  }
  catalogScore = clampScore(catalogScore);

  // ---- Editorial story newsworthiness score ----
  let storyScore = 26;
  if (sourceTypes.length >= 2) storyScore += 22;
  if (sourceTypes.length >= 3) storyScore += 14;
  if (maxRedditScore >= 80) storyScore += 14;
  if (maxRedditScore >= 250) storyScore += 12;
  if (maxSocialLikes >= 20) storyScore += 10;
  if (maxStarGain >= 30 || maxStars >= 300) storyScore += 14;
  if (/\b(leak|leaked|announced|official|launch|pre-?order|breakthrough|v1\.0|major update|first look|dmca|shutdown|recomp|decomp|open source|price drop|shipping)\b/i.test(combinedText)) {
    storyScore += 16;
  }
  if (targetTable === 'devices' || targetTable === 'emulators' || targetTable === 'custom_firmware' || targetTable === 'ports_mods') {
    storyScore += 8;
  }
  if (/\b(help me|beginner question|shipping delay|which device should i)\b/i.test(combinedText)) {
    storyScore -= 25;
  }
  storyScore = clampScore(storyScore);

  const name = cleanProjectName(cluster, signals);
  const slug = slugify(name);
  const supportedOs = detectSupportedOs(combinedText);
  const summary = (cluster.summary || signals.find((s) => s.body)?.body || cluster.title || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);

  const enrichedPayload = {
    name,
    slug,
    description: summary,
    github_url: cluster.github_repo ? `https://github.com/${cluster.github_repo}` : null,
    download_url: cluster.canonical_url,
    version: latestVersion,
    supported_os: supportedOs.length ? supportedOs : (targetTable === 'portmaster_games' ? ['Linux'] : []),
    ready_to_run: readyToRun || undefined,
    port_type: targetTable === 'ports_mods'
      ? (/\brecomp/i.test(combinedText) ? 'recomp' : /\bdecomp/i.test(combinedText) ? 'decomp' : 'port')
      : undefined,
    sources_count: signals.length,
    source_types: sourceTypes,
    verified_feed: verifiedFeed,
  };

  const storyAngle = storyScore >= 55
    ? `${name} — ${sourceTypes.length > 1 ? `trending across ${sourceTypes.join(' + ')}` : `notable ${targetTable.replace('_', ' ')} update`}`
    : null;

  const { route, priority } = computeRouting(catalogScore, storyScore, targetTable, sourceTypes);
  const reasons = [];
  if (verifiedFeed) reasons.push('verified catalog feed');
  if (hasGithub) reasons.push(`GitHub (${cluster.github_repo}${maxStars ? `, ★${maxStars}` : ''})`);
  if (sourceTypes.length > 1) reasons.push(`cross-source (${sourceTypes.join(', ')})`);
  if (maxRedditScore >= 80) reasons.push(`Reddit score ${maxRedditScore}`);

  return {
    target_table: targetTable,
    catalog_score: catalogScore,
    story_score: storyScore,
    scoring_method: 'heuristic',
    scoring_reason: reasons.join(' · ') || 'heuristic domain match',
    story_angle: storyAngle,
    summary,
    enriched_payload: enrichedPayload,
    route,
    priority,
  };
}

function buildLlmPrompt(cluster, signals, baseline) {
  const signalDigest = signals.slice(0, 8).map((s) => ({
    source: s.source_type,
    title: s.title,
    url: s.url,
    author: s.author,
    metrics: s.metrics || safeParse(s.metrics_json, {}),
    excerpt: String(s.body || '').slice(0, 300),
  }));

  return `You are the editorial and catalog triage engine for handhelds.wtf (retro handheld database) and retrohandhelds.gg (retro handheld news & guides).
Evaluate this cross-source cluster and return STRICT JSON only with keys:
- "target_table": one of ${JSON.stringify(TARGET_TABLES)}
- "catalog_score": integer 0-100 (should this be added/updated in handhelds.wtf?)
- "story_score": integer 0-100 (is this genuinely newsworthy for retrohandhelds.gg? High 80+ for leaks, major emulator/CFW breakthroughs, viral ports/recomps, OEM launches; low <40 for routine questions/memes/minor commits)
- "summary": concise 1-2 sentence factual description (max 240 chars)
- "story_angle": short headline/angle if story_score >= 55, else null
- "reason": short explanation of scores (max 140 chars)
- "name": clean project or device name
- "supported_os": subset of ["Android","Linux","Windows","SteamOS"]
- "category": short category label (e.g. "Launcher", "Switch Emulator", "N64 Recomp", "Custom Firmware") or null

Cluster:
${JSON.stringify({
  title: cluster.title,
  canonical_url: cluster.canonical_url,
  github_repo: cluster.github_repo,
  baseline_table: baseline.target_table,
  signals: signalDigest,
}, null, 2)}`;
}

async function callGemini(prompt, apiKey, model) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model || 'gemini-2.5-flash')}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
    }),
    timeoutMs: 25_000,
  });
  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 180)}`);
  const json = await res.json();
  const text = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return JSON.parse(extractJsonBlock(text));
}

async function callOpenAiCompatible(prompt, apiKey, model, baseUrl) {
  const base = (baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
  const res = await fetchWithTimeout(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: model || 'gpt-4o-mini',
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: prompt }],
    }),
    timeoutMs: 25_000,
  });
  if (!res.ok) throw new Error(`LLM API ${res.status}: ${(await res.text()).slice(0, 180)}`);
  const json = await res.json();
  const text = json?.choices?.[0]?.message?.content || '';
  return JSON.parse(extractJsonBlock(text));
}

async function callAnthropic(prompt, apiKey, model) {
  const res = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: model || 'claude-3-5-haiku-latest',
      max_tokens: 600,
      temperature: 0.2,
      messages: [{ role: 'user', content: prompt }],
    }),
    timeoutMs: 25_000,
  });
  if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 180)}`);
  const json = await res.json();
  const text = (json?.content || []).map((c) => c.text || '').join('');
  return JSON.parse(extractJsonBlock(text));
}

function extractJsonBlock(raw) {
  const trimmed = String(raw || '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return fenced[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) return trimmed.slice(firstBrace, lastBrace + 1);
  return trimmed;
}

function safeParse(str, fallback) {
  try { return JSON.parse(str); } catch { return fallback; }
}

/** Score a cluster using configured LLM provider, with deterministic heuristic fallback. */
export async function scoreCluster(cluster, signals = []) {
  const baseline = scoreClusterHeuristic(cluster, signals);
  const provider = getSetting('llm_provider') || 'gemini';
  const apiKey = getSetting('llm_api_key');
  const model = getSetting('llm_model') || 'gemini-2.5-flash';
  const baseUrl = getSetting('llm_base_url');

  if (provider === 'heuristic_only' || (!apiKey && provider !== 'openai_compatible')) {
    return baseline;
  }
  if (provider === 'openai_compatible' && !apiKey && !baseUrl) {
    return baseline;
  }

  try {
    const prompt = buildLlmPrompt(cluster, signals, baseline);
    let llm;
    if (provider === 'gemini') llm = await callGemini(prompt, apiKey, model);
    else if (provider === 'anthropic') llm = await callAnthropic(prompt, apiKey, model);
    else llm = await callOpenAiCompatible(prompt, apiKey, model, baseUrl);

    const targetTable = TARGET_TABLES.includes(llm?.target_table) ? llm.target_table : baseline.target_table;
    const catalogScore = clampScore(llm?.catalog_score ?? baseline.catalog_score);
    const storyScore = clampScore(llm?.story_score ?? baseline.story_score);
    const sourceTypes = [...new Set(signals.map((s) => s.source_type))];
    const { route, priority } = computeRouting(catalogScore, storyScore, targetTable, sourceTypes);
    const name = llm?.name ? String(llm.name).slice(0, 120) : baseline.enriched_payload.name;

    return {
      target_table: targetTable,
      catalog_score: catalogScore,
      story_score: storyScore,
      scoring_method: provider,
      scoring_reason: String(llm?.reason || baseline.scoring_reason).slice(0, 240),
      story_angle: llm?.story_angle ? String(llm.story_angle).slice(0, 240) : baseline.story_angle,
      summary: llm?.summary ? String(llm.summary).slice(0, 320) : baseline.summary,
      enriched_payload: {
        ...baseline.enriched_payload,
        name,
        slug: slugify(name) || baseline.enriched_payload.slug,
        description: llm?.summary ? String(llm.summary).slice(0, 320) : baseline.enriched_payload.description,
        supported_os: Array.isArray(llm?.supported_os) && llm.supported_os.length
          ? llm.supported_os
          : baseline.enriched_payload.supported_os,
        category: llm?.category || baseline.enriched_payload.category || null,
      },
      route,
      priority,
    };
  } catch (e) {
    console.warn(`[scorer] ${provider} fallback to heuristic:`, e.message);
    return { ...baseline, scoring_reason: `${baseline.scoring_reason} (LLM fallback)` };
  }
}
