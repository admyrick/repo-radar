// Phase 2 Hub Triage UI module: Catalog Drafts (#catalog), Story Pitches (#stories), and Sources (#sources).

const TARGET_TABLE_LABELS = {
  emulators: 'Emulators',
  custom_firmware: 'Custom Firmware',
  cfw_apps: 'Apps & Launchers',
  cfw_themes: 'Themes',
  tools_utilities: 'Tools & Utilities',
  ports_mods: 'Ports / Recomps / Mods',
  portmaster_games: 'PortMaster Games',
  gpu_drivers: 'GPU Drivers',
  devices: 'Devices',
  story_only: 'Story Only',
};

const SOURCE_ICONS = {
  github: '🐙',
  github_catalog: '📦',
  reddit: '🟠',
  rss: '📡',
  bluesky: '🦋',
  mastodon: '🐘',
  x: '𝕏',
  discord_channel: '💬',
};

export function createHubViews({ $, $$, esc, fmt, ago, api, toast, fail, app, main, detail, state, refreshStatusSoonCounts, renderBlank }) {
  const hubState = {
    items: [],
    total: 0,
    selId: null,
    detail: null,
    filters: { q: '', status: 'staged', target_table: '', priority: '', sort: 'score' },
    sources: [],
    sourceTypes: {},
  };

  async function loadClusters(view) {
    const f = hubState.filters;
    const isStories = view === 'stories';
    const title = isStories ? 'Story Pitches' : 'Catalog Drafts';
    const statusOpts = isStories
      ? [['staged', 'New pitches'], ['backlog', 'Backlog'], ['claimed_story', 'Claimed'], ['dismissed', 'Dismissed'], ['all', 'All']]
      : [['staged', 'Staged drafts'], ['watching', 'Watching'], ['published', 'Published'], ['dismissed', 'Dismissed'], ['all', 'All']];
    const tableOpts = Object.entries(TARGET_TABLE_LABELS)
      .filter(([k]) => k !== 'story_only')
      .map(([k, v]) => `<option value="${k}" ${f.target_table === k ? 'selected' : ''}>${esc(v)}</option>`).join('');

    main.innerHTML = `
      <div class="toolbar">
        <h1>${title}<span class="total" id="total"></span></h1>
        <button class="btn small" id="pollSourcesBtn" title="Poll Reddit, RSS, Bluesky, Mastodon, PortMaster, and X now">Poll sources</button>
        <button class="btn small ghost" id="digestBtn" title="Send medium-priority digest to Discord now">Send digest</button>
      </div>
      <div class="filters">
        <input class="input" id="cq" type="search" placeholder="Search title, summary, GitHub repo, notes" value="${esc(f.q)}">
        <select class="select" id="cStatus" aria-label="Status">
          ${statusOpts.map(([v, l]) => `<option value="${v}" ${f.status === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}
        </select>
        ${!isStories ? `<select class="select" id="cTable" aria-label="Target table"><option value="">All types</option>${tableOpts}</select>` : ''}
        <select class="select" id="cPriority" aria-label="Priority">
          <option value="">All priorities</option>
          <option value="high" ${f.priority === 'high' ? 'selected' : ''}>High (immediate)</option>
          <option value="medium" ${f.priority === 'medium' ? 'selected' : ''}>Medium (digest)</option>
          <option value="low" ${f.priority === 'low' ? 'selected' : ''}>Low</option>
        </select>
        <select class="select" id="cSort" aria-label="Sort">
          <option value="score" ${f.sort === 'score' ? 'selected' : ''}>Top score</option>
          <option value="signals" ${f.sort === 'signals' ? 'selected' : ''}>Most sources</option>
          <option value="newest" ${f.sort === 'newest' ? 'selected' : ''}>Newest seen</option>
        </select>
      </div>
      <div class="list" id="list" role="listbox" aria-label="${title}"></div>`;

    let t;
    $('#cq').oninput = (e) => { clearTimeout(t); t = setTimeout(() => { f.q = e.target.value.trim(); fetchClusterList(view); }, 250); };
    $('#cStatus').onchange = (e) => { f.status = e.target.value; fetchClusterList(view); };
    if ($('#cTable')) $('#cTable').onchange = (e) => { f.target_table = e.target.value; fetchClusterList(view); };
    $('#cPriority').onchange = (e) => { f.priority = e.target.value; fetchClusterList(view); };
    $('#cSort').onchange = (e) => { f.sort = e.target.value; fetchClusterList(view); };
    $('#pollSourcesBtn').onclick = async () => {
      try { await api('/run/sources', { method: 'POST' }); state.wasRunning = true; toast('Polling multi-source feeds…'); }
      catch (e) { fail(e); }
    };
    $('#digestBtn').onclick = async (e) => {
      e.target.disabled = true;
      try {
        const r = await api('/digest/send', { method: 'POST' });
        toast(r.sent ? `Digest sent (${r.catalog} drafts, ${r.stories} stories)` : 'No unnotified medium-priority items to digest');
      } catch (err) { fail(err); }
      e.target.disabled = false;
    };

    await fetchClusterList(view);
  }

  async function fetchClusterList(view) {
    const f = hubState.filters;
    const params = new URLSearchParams({ view, status: f.status, sort: f.sort, limit: 100 });
    if (f.q) params.set('q', f.q);
    if (f.target_table && view === 'catalog') params.set('target_table', f.target_table);
    if (f.priority) params.set('priority', f.priority);
    try {
      const res = await api(`/clusters?${params}`);
      hubState.items = res.items || [];
      hubState.total = res.total || 0;
      if (!hubState.items.some((x) => x.id === hubState.selId)) hubState.selId = hubState.items[0]?.id ?? null;
      renderClusterRows(view);
      if (hubState.selId) showClusterDetail(hubState.selId, view);
      else renderBlank();
    } catch (e) { fail(e); }
  }

  function renderClusterRows(view) {
    const list = $('#list');
    if (!list) return;
    $('#total').textContent = hubState.total ? fmt.format(hubState.total) : '';
    const isStories = view === 'stories';
    if (!hubState.items.length) {
      list.innerHTML = `<div class="empty"><h2>${isStories ? 'No story pitches here' : 'No catalog drafts here'}</h2>
        <p>Press <b>Poll sources</b> to fetch PortMaster, Reddit, GBAtemp, Bluesky, and Mastodon signals, or adjust your status filter.</p></div>`;
      return;
    }

    list.innerHTML = hubState.items.map((c) => {
      const score = isStories ? c.story_score : c.catalog_score;
      const scoreCls = score >= 78 ? 'hi' : score >= 55 ? 'med' : '';
      const srcPills = (c.source_types || []).map((st) => `<span class="pill match">${SOURCE_ICONS[st] || '•'} ${esc(st)}</span>`).join('');
      return `<div class="row cluster-row${c.id === hubState.selId ? ' sel' : ''}" role="option" aria-selected="${c.id === hubState.selId}" data-id="${c.id}">
        <div class="score-badge ${scoreCls}" title="${isStories ? 'Story score' : 'Catalog score'}">${score}</div>
        <div class="name">${esc(c.enriched_payload?.name || c.title)}</div>
        <div class="meta">
          <span class="pill ${c.priority === 'high' ? 'ev' : ''}">${esc(c.priority)}</span>
          <span>${esc(ago(c.last_seen_at))}</span>
        </div>
        <div class="desc">${esc(isStories && c.story_angle ? c.story_angle : (c.summary || c.canonical_url))}</div>
        <div class="tags">
          <span class="pill new">${esc(TARGET_TABLE_LABELS[c.target_table] || c.target_table)}</span>
          ${c.status !== 'staged' ? `<span class="pill">${esc(c.status)}</span>` : ''}
          ${c.signal_count > 1 ? `<span class="pill ev">${c.signal_count} signals</span>` : ''}
          ${srcPills}
        </div>
      </div>`;
    }).join('');

    list.onclick = (e) => {
      const row = e.target.closest('.row');
      if (!row) return;
      const id = Number(row.dataset.id);
      hubState.selId = id;
      $$('.row').forEach((r) => { const on = Number(r.dataset.id) === id; r.classList.toggle('sel', on); r.setAttribute('aria-selected', on); });
      showClusterDetail(id, view);
      app.classList.add('show-detail');
    };
  }

  let clusterReq = 0;
  async function showClusterDetail(id, view) {
    const req = ++clusterReq;
    let c;
    try { c = await api(`/clusters/${id}`); } catch (e) { return fail(e); }
    if (req !== clusterReq) return;
    hubState.detail = c;
    const isStories = view === 'stories';
    const wtfCfg = state.status?.wtf;
    const tableOptions = Object.entries(TARGET_TABLE_LABELS)
      .map(([k, v]) => `<option value="${k}" ${c.target_table === k ? 'selected' : ''}>${esc(v)}</option>`).join('');

    detail.innerHTML = `
      <div class="head">
        <button class="btn small back" id="cBack">Back to list</button>
        <div class="title">
          <div class="score-badge lg ${Math.max(c.catalog_score, c.story_score) >= 78 ? 'hi' : 'med'}">${isStories ? c.story_score : c.catalog_score}</div>
          <div>
            <h2><a href="${esc(c.canonical_url)}" target="_blank" rel="noopener">${esc(c.enriched_payload?.name || c.title)}</a></h2>
            <div class="sub">
              Catalog <b>${c.catalog_score}/100</b> · Story <b>${c.story_score}/100</b> · ${esc(c.scoring_method)} · seen ${esc(ago(c.last_seen_at))}
            </div>
          </div>
        </div>
        ${c.story_angle ? `<p class="desc"><b>Story angle:</b> ${esc(c.story_angle)}</p>` : ''}
        ${c.summary ? `<p class="desc">${esc(c.summary)}</p>` : ''}
        <div class="facts">
          <span>Target: <select class="select" id="cTargetSel" style="padding:2px 6px;font-size:13px">${tableOptions}</select></span>
          <span>Status: <b>${esc(c.status)}</b></span>
          ${c.github_repo ? `<span>GitHub: <a href="https://github.com/${esc(c.github_repo)}" target="_blank" rel="noopener"><b>${esc(c.github_repo)}</b></a></span>` : ''}
          ${c.enriched_payload?.supported_os?.length ? `<span>OS: <b>${esc(c.enriched_payload.supported_os.join(', '))}</b></span>` : ''}
          ${c.scoring_reason ? `<span>Reason: ${esc(c.scoring_reason)}</span>` : ''}
        </div>
        <div class="actions">
          ${isStories ? `
            <button class="act a${c.status === 'claimed_story' ? ' on' : ''}" id="cClaim"><span class="face a">A</span>${c.status === 'claimed_story' ? 'Claimed' : 'Claim Story'}</button>
            <button class="btn small" id="cBacklog">Save to Backlog</button>
            <button class="act b${c.status === 'dismissed' ? ' on' : ''}" id="cDismiss"><span class="face b">B</span>Dismiss</button>
          ` : `
            <button class="act a${c.status === 'published' ? ' on' : ''}" id="cPublish"><span class="face a">A</span>${wtfCfg?.configured ? 'Publish to WTF' : 'Mark Published'}</button>
            <button class="btn small" id="cWatch">Watch</button>
            <button class="act b${c.status === 'dismissed' ? ' on' : ''}" id="cDismiss"><span class="face b">B</span>Dismiss</button>
            <span class="spacer"></span>
            ${wtfCfg?.configured ? `<button class="btn small ghost" id="cStage">${c.wtf_candidate_id ? 'Re-sync Draft' : 'Stage to WTF'}</button>` : ''}
            ${wtfCfg?.admin_url ? `<a class="btn small ghost" href="${esc(wtfCfg.admin_url)}" target="_blank" rel="noopener">Edit in Admin</a>` : ''}
          `}
        </div>
        <div class="notes">
          <label class="sr-only" for="cNotes">Notes</label>
          <textarea id="cNotes" placeholder="Editorial angle, verification notes, or catalog tweaks…">${esc(c.notes || '')}</textarea>
          <div class="saved" id="cNotesSaved"></div>
        </div>
      </div>
      <div class="pane">
        <h3 class="pane-head">Clustered Signals (${c.signals?.length || 0})</h3>
        <ul class="timeline">
          ${(c.signals || []).map((s) => `<li>
            <span class="ico" aria-hidden="true">${SOURCE_ICONS[s.source_type] || '•'}</span>
            <div>
              <div class="t"><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a></div>
              <div class="b">${esc(s.source_type)}${s.author ? ` · ${esc(s.author)}` : ''}${s.metrics?.score ? ` · ▲ ${s.metrics.score}` : ''}${s.metrics?.stars ? ` · ★ ${s.metrics.stars}` : ''}${s.metrics?.likes ? ` · ♥ ${s.metrics.likes}` : ''}</div>
              ${s.body ? `<div class="b" style="margin-top:4px">${esc(s.body.slice(0, 280))}</div>` : ''}
            </div>
            <span class="when">${esc(ago(s.published_at || s.fetched_at))}</span>
          </li>`).join('')}
        </ul>
      </div>`;

    $('#cBack').onclick = () => app.classList.remove('show-detail');
    $('#cTargetSel').onchange = async (e) => {
      try {
        await api(`/clusters/${c.id}`, { method: 'PATCH', body: { target_table: e.target.value } });
        toast(`Target set to ${e.target.value}`);
        fetchClusterList(view);
      } catch (err) { fail(err); }
    };

    const setStatusBtn = async (status, label) => {
      try {
        await api(`/clusters/${c.id}`, { method: 'PATCH', body: { status } });
        toast(`${label}: ${c.title.slice(0, 50)}`);
        fetchClusterList(view);
        refreshStatusSoonCounts();
      } catch (err) { fail(err); }
    };

    if ($('#cClaim')) $('#cClaim').onclick = () => setStatusBtn(c.status === 'claimed_story' ? 'staged' : 'claimed_story', 'Story claimed');
    if ($('#cBacklog')) $('#cBacklog').onclick = () => setStatusBtn('backlog', 'Saved to backlog');
    if ($('#cWatch')) $('#cWatch').onclick = () => setStatusBtn('watching', 'Watching');
    if ($('#cDismiss')) $('#cDismiss').onclick = () => setStatusBtn('dismissed', 'Dismissed');
    if ($('#cStage')) $('#cStage').onclick = async (e) => {
      e.target.disabled = true;
      try { await api(`/clusters/${c.id}/stage`, { method: 'POST' }); toast('Staged to handhelds.wtf discovery_candidates'); showClusterDetail(c.id, view); }
      catch (err) { fail(err); e.target.disabled = false; }
    };
    if ($('#cPublish')) $('#cPublish').onclick = async (e) => {
      e.target.disabled = true;
      try {
        const res = await api(`/clusters/${c.id}/publish`, { method: 'POST' });
        toast(res.mode === 'published'
          ? `Published to handhelds.wtf (${res.table})`
          : (res.message || 'Published'));
        fetchClusterList(view);
        refreshStatusSoonCounts();
      } catch (err) { fail(err); e.target.disabled = false; }
    };

    let nt;
    $('#cNotes').oninput = (e) => {
      clearTimeout(nt);
      $('#cNotesSaved').textContent = '';
      nt = setTimeout(async () => {
        try { await api(`/clusters/${c.id}`, { method: 'PATCH', body: { notes: e.target.value } }); $('#cNotesSaved').textContent = 'Saved'; }
        catch (err) { fail(err); }
      }, 600);
    };
  }

  // ---------------------------------------------------------------------------
  // Sources management view (#sources)
  // ---------------------------------------------------------------------------
  async function loadSources() {
    main.innerHTML = `<div class="page"><p style="color:var(--muted)">Loading sources…</p></div>`;
    try {
      const res = await api('/sources');
      hubState.sources = res.items || [];
      hubState.sourceTypes = res.types || {};
    } catch (e) { return fail(e); }
    renderSources();
  }

  function renderSources() {
    const groups = new Map();
    for (const s of hubState.sources) {
      if (!groups.has(s.type)) groups.set(s.type, []);
      groups.get(s.type).push(s);
    }

    main.innerHTML = `<div class="page">
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
        <h2 style="margin:0;margin-right:auto">Pluggable Discovery Sources</h2>
        <button class="btn primary small" id="pollAllSrc">Poll all sources now</button>
      </div>
      <p class="hint" style="margin-top:8px">
        Repo Radar polls all 6 signal channels (GitHub + PortMaster/Obtainium, Reddit, Community RSS/YouTube/Itch, Bluesky, Mastodon, X/Twitter, plus live Discord Announcement channels configured in Settings) and clusters cross-source mentions over a 72-hour window.
      </p>

      <form class="src-add" id="srcAdd">
        <select class="select" id="srcType">
          <option value="reddit">Reddit Subreddit</option>
          <option value="rss">RSS / Atom / YouTube Feed</option>
          <option value="bluesky">Bluesky Search / Actor</option>
          <option value="mastodon">Mastodon Hashtag</option>
          <option value="github_catalog">Structured Catalog (PortMaster / Obtainium / Awesome)</option>
          <option value="x">X / Twitter Query</option>
        </select>
        <input class="input" id="srcName" placeholder="Display name (e.g. Retro Game Corps YouTube)" required>
        <input class="input" id="srcTarget" placeholder="Subreddit, RSS URL, YouTube channel ID, query, or #tag" required>
        <button class="btn primary">Add source</button>
      </form>

      ${[...groups.entries()].map(([type, rows]) => `
        <div class="kw-group">
          <h3>${SOURCE_ICONS[type] || '•'} ${esc(hubState.sourceTypes[type] || type)}</h3>
          ${rows.map((s) => {
            const summary = s.config?.subreddit ? `r/${s.config.subreddit} (${s.config.sort || 'hot'})`
              : s.config?.url ? s.config.url
              : s.config?.query ? `query: ${s.config.query}`
              : s.config?.tag ? `${s.config.instance || ''} #${s.config.tag}`
              : JSON.stringify(s.config);
            return `<div class="kw${s.enabled ? '' : ' off'}" data-id="${s.id}">
              <input type="checkbox" class="switch" ${s.enabled ? 'checked' : ''} aria-label="Enable ${esc(s.name)}">
              <div class="q">${esc(s.name)}<div style="font-weight:400;font-size:12px;color:var(--muted)">${esc(summary)}</div></div>
              <div class="nums">${s.last_error ? `<span style="color:var(--b)">${esc(s.last_error.slice(0, 60))}</span>` : s.last_run_at ? `<b>${s.last_item_count}</b> signals` : 'Not polled'}</div>
              <div class="nums">${s.last_run_at ? esc(ago(s.last_run_at)) : '—'}</div>
              <div class="ops">
                <button class="btn small ghost" data-op="poll">Poll</button>
                <button class="btn small ghost danger" data-op="delete">Delete</button>
              </div>
            </div>`;
          }).join('')}
        </div>
      `).join('')}
    </div>`;

    $('#pollAllSrc').onclick = async () => {
      try { await api('/run/sources', { method: 'POST' }); state.wasRunning = true; toast('Polling all enabled sources…'); }
      catch (e) { fail(e); }
    };

    $('#srcAdd').onsubmit = async (e) => {
      e.preventDefault();
      const type = $('#srcType').value;
      const name = $('#srcName').value.trim();
      const target = $('#srcTarget').value.trim();
      let config = {};
      if (type === 'reddit') config = { subreddit: target.replace(/^r\//i, ''), sort: 'hot', limit: 25, min_score: 10 };
      else if (type === 'rss') config = /^UC[\w-]{10,}$/.test(target) ? { youtube_channel_id: target, category: 'youtube', max_items: 15 } : { url: target, category: 'rss', max_items: 20 };
      else if (type === 'bluesky') config = target.includes('.') && !target.includes(' ') ? { actor: target.replace(/^@/, ''), limit: 20 } : { query: target, limit: 25, min_likes: 3 };
      else if (type === 'mastodon') config = { instance: 'https://fosstodon.org', tag: target.replace(/^#/, ''), limit: 20 };
      else if (type === 'github_catalog') config = { kind: target.endsWith('.json') ? 'obtainium' : 'awesome', url: target, max_items: 40 };
      else if (type === 'x') config = { query: target, limit: 20 };
      try {
        await api('/sources', { method: 'POST', body: { type, name, config, enabled: true } });
        toast(`Added source "${name}"`);
        loadSources();
        refreshStatusSoonCounts();
      } catch (err) { fail(err); }
    };

    main.querySelector('.page').onclick = async (e) => {
      const row = e.target.closest('.kw');
      if (!row) return;
      const id = Number(row.dataset.id);
      const op = e.target.closest('[data-op]')?.dataset.op;
      if (op === 'poll') {
        e.target.disabled = true;
        e.target.textContent = 'Polling…';
        try {
          const r = await api(`/sources/${id}/poll`, { method: 'POST' });
          toast(`Fetched ${r.fetched} items (${r.signals_inserted} new signals → ${r.clusters_updated} clusters)`);
          loadSources();
          refreshStatusSoonCounts();
        } catch (err) { fail(err); e.target.disabled = false; e.target.textContent = 'Poll'; }
      } else if (op === 'delete') {
        if (!confirm('Remove this source? Existing clustered signals stay in SQLite.')) return;
        try { await api(`/sources/${id}`, { method: 'DELETE' }); loadSources(); refreshStatusSoonCounts(); }
        catch (err) { fail(err); }
      }
    };

    main.querySelector('.page').onchange = async (e) => {
      if (!e.target.matches('.switch')) return;
      const id = Number(e.target.closest('.kw').dataset.id);
      try {
        await api(`/sources/${id}`, { method: 'PATCH', body: { enabled: e.target.checked } });
        e.target.closest('.kw').classList.toggle('off', !e.target.checked);
        refreshStatusSoonCounts();
      } catch (err) { fail(err); }
    };
  }

  function moveCluster(delta, view) {
    const i = hubState.items.findIndex((x) => x.id === hubState.selId);
    const next = hubState.items[Math.max(0, Math.min(hubState.items.length - 1, (i < 0 ? 0 : i + delta)))];
    if (next) {
      hubState.selId = next.id;
      $$('.row').forEach((r) => { const on = Number(r.dataset.id) === next.id; r.classList.toggle('sel', on); r.setAttribute('aria-selected', on); });
      $(`.row[data-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
      showClusterDetail(next.id, view);
    }
  }

  function triggerQuickAction(key) {
    if (key === 'a') ($('#cPublish') || $('#cClaim'))?.click();
    if (key === 'b') $('#cDismiss')?.click();
    if (key === 'o' && hubState.detail?.canonical_url) window.open(hubState.detail.canonical_url, '_blank', 'noopener');
    if (key === 'n' && $('#cNotes')) $('#cNotes').focus();
  }

  return { loadClusters, loadSources, moveCluster, triggerQuickAction };
}
