// Repo Radar Hub dashboard. Plain JS, no build step.
import { createHubViews } from './hub.js';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = new Intl.NumberFormat();
const app = $('#app');
const main = $('#main');
const detail = $('#detail');

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

function ago(iso, { future = false } = {}) {
  if (!iso) return '—';
  const diff = (Date.parse(iso) - Date.now()) / 1000;
  const abs = Math.abs(diff);
  const unit = abs < 60 ? [Math.round(abs), 's'] : abs < 3600 ? [Math.round(abs / 60), 'm'] : abs < 86400 ? [Math.round(abs / 3600), 'h']
    : abs < 86400 * 45 ? [Math.round(abs / 86400), 'd'] : abs < 86400 * 365 ? [Math.round(abs / 86400 / 30), 'mo'] : [Math.round(abs / 86400 / 365), 'y'];
  const s = `${unit[0]}${unit[1]}`;
  if (future || diff > 0) return diff > 0 ? `in ${s}` : 'now';
  return abs < 45 ? 'just now' : `${s} ago`;
}
const dayLabel = (iso) => {
  const d = new Date(iso); const t = new Date();
  const y = new Date(); y.setDate(t.getDate() - 1);
  if (d.toDateString() === t.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
};

const EVENT_ICONS = { release: '🚀', tag: '🏷️', push: '⬆️', stars: '⭐', readme: '📄', description: '✏️', archived: '📦', missing: '❓' };
const EVENT_NAMES = { release: 'Releases', tag: 'Tags', push: 'Commits', stars: 'Star spikes', readme: 'README changes', description: 'Description changes', archived: 'Archived', missing: 'Gone' };
const LIST_VIEWS = ['inbox', 'tracked', 'dismissed'];
const DEFAULT_SORT = { inbox: 'newest', tracked: 'activity', dismissed: 'newest' };

const state = {
  view: 'inbox',
  filters: { q: '', keyword: '', language: '', sort: '', source: '' },
  items: [], total: 0, selId: null, selected: new Set(),
  events: [], eventsTotal: 0, eventFilter: { type: '', unseen: true }, selEventId: null,
  detail: null, tab: 'readme',
  status: null, keywords: [], languages: [], undo: [],
  wasRunning: false,
};

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------
let toastTimer;
function toast(msg, { action, onAction, error = false, ms = 4500 } = {}) {
  const t = $('#toast');
  t.className = `toast${error ? ' err' : ''}`;
  t.innerHTML = `<span>${esc(msg)}</span>${action ? `<button class="btn small">${esc(action)}</button>` : ''}`;
  t.hidden = false;
  if (action) $('button', t).onclick = () => { t.hidden = true; onAction(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
const fail = (e) => toast(e.message || String(e), { error: true, ms: 7000 });

// ---------------------------------------------------------------------------
// Status / sidebar
// ---------------------------------------------------------------------------
async function refreshStatus() {
  try {
    const s = await api('/status');
    state.status = s;
    for (const k of ['inbox', 'tracked', 'dismissed']) setCount(k, s.counts[k]);
    setCount('activity', s.unseen_events, true);
    setCount('keywords', s.keywords.enabled);
    if (s.hub) {
      setCount('catalog', s.hub.catalog_staged, true);
      setCount('stories', s.hub.story_staged, true);
      setCount('sources', s.hub.sources?.enabled);
    }
    renderRunbox();
    if (state.wasRunning && !s.run.running) {
      // A run just finished: pull fresh data.
      if (LIST_VIEWS.includes(state.view)) loadList({ keepSel: true });
      if (state.view === 'catalog' || state.view === 'stories') hub.loadClusters(state.view);
      if (state.view === 'sources') hub.loadSources();
      if (state.view === 'activity') loadEvents();
      if (state.view === 'keywords') loadKeywords();
    }
    state.wasRunning = s.run.running;
  } catch { /* offline: keep last state */ }
  setTimeout(refreshStatus, state.status?.run.running ? 4000 : 20000);
}
function setCount(k, n, hot = false) {
  const el = $(`[data-count="${k}"]`);
  if (!el) return;
  el.textContent = n ? fmt.format(n) : '';
  el.classList.toggle('hot', hot && n > 0);
}
function renderRunbox() {
  const s = state.status;
  if (!s) return;
  const r = s.run;
  const last = r.last_run;
  let line;
  if (r.running) line = `<div class="state"><span class="dot live"></span><span class="txt">Running discovery…</span></div>`;
  else if (!last) line = `<div class="state"><span class="dot"></span><span class="txt">First check starts shortly</span></div>`;
  else if (last.status === 'error') line = `<div class="state"><span class="dot err"></span><span class="txt">Last check failed ${esc(ago(last.finished_at))}</span></div>`;
  else line = `<div class="state"><span class="dot ok"></span><span class="txt">Checked ${esc(ago(last.finished_at))}</span></div>`;
  const warn = !s.github.token ? `<div class="txt"><a href="#settings">Add a GitHub token</a> to turn on update checks.</div>` : '';
  const discord = s.discord.mode === 'bot' && !s.discord.connected ? `<div class="txt">Discord bot is offline. <a href="#settings">Check settings</a>.</div>` : '';
  $('#runbox').innerHTML = `${line}
    ${!r.running && last ? `<div class="txt">Next check ${esc(ago(r.next_run_at, { future: true }))}</div>` : ''}
    ${warn}${discord}
    <button class="btn small" id="runNow" ${r.running ? 'disabled' : ''} title="Run full hub check now">${r.running ? 'Running' : 'Check now'}</button>`;
  $('#runNow').onclick = async () => {
    try { await api('/run', { method: 'POST' }); state.wasRunning = true; toast('Running full hub check now'); refreshStatusSoon(); } catch (e) { fail(e); }
  };
}
let soon;
function refreshStatusSoon() { clearTimeout(soon); soon = setTimeout(async () => { const s = await api('/status').catch(() => null); if (s) { state.status = s; renderRunbox(); } }, 800); }

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------
const ALL_VIEWS = ['catalog', 'stories', 'sources', 'inbox', 'tracked', 'dismissed', 'activity', 'keywords', 'settings'];
function route() {
  const [view, qs] = (location.hash.slice(1) || 'catalog').split('?');
  const params = new URLSearchParams(qs || '');
  const changed = view !== state.view;
  state.view = ALL_VIEWS.includes(view) ? view : 'catalog';
  if (changed || params.has('keyword')) {
    state.filters = { q: '', keyword: params.get('keyword') || '', language: '', sort: '', source: '' };
    state.selected.clear();
  }
  $$('#nav a').forEach((a) => { if (a.dataset.view === state.view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  app.classList.toggle('wide-main', ['keywords', 'settings', 'sources'].includes(state.view));
  app.classList.remove('show-detail');
  if (state.view === 'catalog' || state.view === 'stories') hub.loadClusters(state.view);
  else if (state.view === 'sources') hub.loadSources();
  else if (LIST_VIEWS.includes(state.view)) loadMeta().catch(() => {}).then(() => loadList());
  else if (state.view === 'activity') loadEvents();
  else if (state.view === 'keywords') loadKeywords();
  else if (state.view === 'settings') loadSettings();
}
window.addEventListener('hashchange', route);

// ---------------------------------------------------------------------------
// Repo lists
// ---------------------------------------------------------------------------
async function loadMeta() {
  [state.keywords, state.languages] = await Promise.all([api('/keywords'), api('/languages')]);
}

async function loadList({ append = false, keepSel = false } = {}) {
  const f = state.filters;
  const params = new URLSearchParams({ status: state.view, sort: f.sort || DEFAULT_SORT[state.view], limit: 100, offset: append ? state.items.length : 0 });
  for (const k of ['q', 'keyword', 'language', 'source']) if (f[k]) params.set(k, f[k]);
  if (!append) renderListFrame();
  try {
    const res = await api(`/repos?${params}`);
    state.items = append ? state.items.concat(res.items) : res.items;
    state.total = res.total;
    if (!keepSel || !state.items.some((r) => r.id === state.selId)) state.selId = state.items[0]?.id ?? null;
    renderRows();
    if (state.selId && (!state.detail || state.detail.id !== state.selId)) showDetail(state.selId);
    if (!state.selId) renderBlank();
  } catch (e) { fail(e); }
}

function renderListFrame() {
  const f = state.filters;
  const title = { inbox: 'Inbox', tracked: 'Tracked', dismissed: 'Dismissed' }[state.view];
  const kwOpts = state.keywords.map((k) => `<option value="${k.id}" ${String(k.id) === String(f.keyword) ? 'selected' : ''}>${esc(k.query)}</option>`).join('');
  const langOpts = state.languages.map((l) => `<option ${l.language === f.language ? 'selected' : ''}>${esc(l.language)}</option>`).join('');
  const sort = f.sort || DEFAULT_SORT[state.view];
  const sortOpts = [['newest', 'Newest found'], ['created', 'Newest repos'], ['pushed', 'Recently pushed'], ['activity', 'Latest update'], ['stars', 'Most stars'], ['trending', 'Fastest growing'], ['name', 'Name']]
    .map(([v, l]) => `<option value="${v}" ${v === sort ? 'selected' : ''}>${l}</option>`).join('');
  main.innerHTML = `
    <div class="toolbar">
      <h1>${title}<span class="total" id="total"></span></h1>
      ${state.view === 'tracked' ? `<button class="btn small" id="addRepo">Track a repo</button>` : ''}
      <button class="btn small ghost" id="helpBtn" title="Keyboard shortcuts (?)">Shortcuts</button>
    </div>
    <div class="filters">
      <label class="sr-only" for="q">Search</label>
      <input class="input" id="q" type="search" placeholder="Search name, description, topics, notes" value="${esc(f.q)}">
      <select class="select" id="fKeyword" aria-label="Keyword"><option value="">All keywords</option>${kwOpts}</select>
      <select class="select" id="fLang" aria-label="Language"><option value="">All languages</option>${langOpts}</select>
      ${state.view === 'inbox' ? `<select class="select" id="fSource" aria-label="Found as">
        <option value="">New and active</option><option value="new" ${f.source === 'new' ? 'selected' : ''}>New repos only</option>
        <option value="active" ${f.source === 'active' ? 'selected' : ''}>Active repos only</option></select>` : ''}
      <select class="select" id="fSort" aria-label="Sort">${sortOpts}</select>
    </div>
    <div class="list" id="list" role="listbox" aria-label="${title}"></div>
    <div class="bulkbar" id="bulk" hidden></div>`;
  let t;
  $('#q').oninput = (e) => { clearTimeout(t); t = setTimeout(() => { f.q = e.target.value.trim(); loadList(); }, 250); };
  $('#fKeyword').onchange = (e) => { f.keyword = e.target.value; loadList(); };
  $('#fLang').onchange = (e) => { f.language = e.target.value; loadList(); };
  $('#fSort').onchange = (e) => { f.sort = e.target.value; loadList(); };
  if ($('#fSource')) $('#fSource').onchange = (e) => { f.source = e.target.value; loadList(); };
  $('#helpBtn').onclick = () => $('#help').showModal();
  if ($('#addRepo')) $('#addRepo').onclick = addRepoPrompt;
}

function rowHtml(r) {
  const kws = r.matched_keywords.map((id) => state.keywords.find((k) => k.id === id)?.query).filter(Boolean);
  const when = state.view === 'inbox'
    ? (r.source === 'new' ? `created ${ago(r.gh_created_at)}` : `pushed ${ago(r.gh_pushed_at)}`)
    : state.view === 'tracked' ? (r.last_event_at ? `updated ${ago(r.last_event_at)}` : `pushed ${ago(r.gh_pushed_at)}`)
      : `dismissed ${ago(r.status_changed_at)}`;
  return `<div class="row${r.id === state.selId ? ' sel' : ''}" role="option" aria-selected="${r.id === state.selId}" data-id="${r.id}">
    <input type="checkbox" aria-label="Select ${esc(r.full_name)}" ${state.selected.has(r.id) ? 'checked' : ''}>
    <img src="${esc(r.avatar_url)}&s=72" alt="" loading="lazy">
    <div class="name"><span class="owner">${esc(r.owner)}/</span>${esc(r.name)}</div>
    <div class="meta"><span class="stars">★ ${fmt.format(r.stars)}</span>${r.star_delta > 0 ? `<span class="delta">+${fmt.format(r.star_delta)}</span>` : ''}</div>
    <div class="desc">${esc(r.description || 'No description')}</div>
    <div class="tags">
      ${state.view === 'inbox' && r.source === 'new' ? '<span class="pill new">New repo</span>' : ''}
      ${r.unseen_events ? `<span class="pill ev">${r.unseen_events} update${r.unseen_events > 1 ? 's' : ''}</span>` : ''}
      ${r.archived ? '<span class="pill">Archived</span>' : ''}
      ${r.language ? `<span>${esc(r.language)}</span>` : ''}
      <span>${esc(when)}</span>
      ${kws.slice(0, 3).map((k) => `<span class="pill match">${esc(k)}</span>`).join('')}
    </div>
  </div>`;
}

function renderRows() {
  const list = $('#list');
  if (!list) return;
  $('#total').textContent = state.total ? fmt.format(state.total) : '';
  if (!state.items.length) {
    const msg = {
      inbox: state.filters.q || state.filters.keyword || state.filters.language
        ? ['Nothing matches these filters', 'Clear the search or pick another keyword.']
        : ['Inbox is clear', 'New repos matching your keywords land here after each check. Press “Check now” to look straight away, or add keywords.'],
      tracked: ['Nothing tracked yet', 'Press A on a repo in the inbox to track it, or use “Track a repo” to add one by name.'],
      dismissed: ['Nothing dismissed', 'Repos you dismiss with B are kept here so they never come back to the inbox.'],
    }[state.view];
    list.innerHTML = `<div class="empty"><h2>${msg[0]}</h2><p>${msg[1]}</p></div>`;
  } else {
    list.innerHTML = state.items.map(rowHtml).join('') +
      (state.items.length < state.total ? `<div class="more"><button class="btn small" id="more">Show ${Math.min(100, state.total - state.items.length)} more</button></div>` : '');
  }
  list.onclick = (e) => {
    const row = e.target.closest('.row');
    if (e.target.id === 'more') return loadList({ append: true });
    if (!row) return;
    const id = Number(row.dataset.id);
    if (e.target.matches('input[type=checkbox]')) { toggleSelected(id, e.target.checked); return; }
    select(id);
    app.classList.add('show-detail');
  };
  renderBulk();
}

function toggleSelected(id, on) {
  if (on) state.selected.add(id); else state.selected.delete(id);
  const cb = $(`.row[data-id="${id}"] input`);
  if (cb) cb.checked = on;
  renderBulk();
}

function renderBulk() {
  const bar = $('#bulk');
  if (!bar) return;
  const n = state.selected.size;
  bar.hidden = !n;
  if (!n) return;
  bar.innerHTML = `<span>${n} selected</span>
    ${state.view !== 'tracked' ? '<button class="act a" data-bulk="tracked"><span class="face a">A</span>Track</button>' : ''}
    ${state.view !== 'dismissed' ? '<button class="act b" data-bulk="dismissed"><span class="face b">B</span>Dismiss</button>' : ''}
    ${state.view !== 'inbox' ? '<button class="btn small" data-bulk="inbox">Back to inbox</button>' : ''}
    <button class="btn small ghost" data-bulk="clear">Clear</button>`;
  bar.onclick = async (e) => {
    const b = e.target.closest('[data-bulk]');
    if (!b) return;
    if (b.dataset.bulk === 'clear') { state.selected.clear(); renderRows(); return; }
    const ids = [...state.selected];
    try {
      await api('/repos/bulk', { method: 'POST', body: { ids, status: b.dataset.bulk } });
      state.selected.clear();
      toast(`${b.dataset.bulk === 'tracked' ? 'Tracked' : b.dataset.bulk === 'dismissed' ? 'Dismissed' : 'Moved'} ${ids.length} repos`);
      loadList();
      refreshStatusSoonCounts();
    } catch (err) { fail(err); }
  };
}

function select(id, { scroll = false } = {}) {
  state.selId = id;
  $$('.row').forEach((r) => { const on = Number(r.dataset.id) === id; r.classList.toggle('sel', on); r.setAttribute('aria-selected', on); });
  if (scroll) $(`.row[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
  showDetail(id);
}

function move(delta) {
  if (state.view === 'activity') return moveEvent(delta);
  const i = state.items.findIndex((r) => r.id === state.selId);
  const next = state.items[Math.max(0, Math.min(state.items.length - 1, (i < 0 ? 0 : i + delta)))];
  if (next) select(next.id, { scroll: true });
}

async function triage(id, status) {
  const repo = state.items.find((r) => r.id === id) || (state.detail?.id === id ? state.detail : null);
  if (!repo || repo.status === status) return;
  const from = repo.status;
  try {
    await api(`/repos/${id}`, { method: 'PATCH', body: { status } });
  } catch (e) { return fail(e); }
  state.undo.push({ id, from });
  const verb = { tracked: 'Tracked', dismissed: 'Dismissed', inbox: 'Moved to inbox' }[status];
  toast(`${verb} ${repo.full_name}`, { action: 'Undo', onAction: undo });
  if (LIST_VIEWS.includes(state.view) && state.view !== status) {
    const i = state.items.findIndex((r) => r.id === id);
    state.items.splice(i, 1);
    state.total = Math.max(0, state.total - 1);
    state.selected.delete(id);
    const next = state.items[Math.min(i, state.items.length - 1)];
    state.selId = next?.id ?? null;
    renderRows();
    if (next) { select(next.id, { scroll: true }); } else renderBlank();
  } else if (state.detail?.id === id) {
    showDetail(id);
  }
  refreshStatusSoonCounts();
}

async function undo() {
  const last = state.undo.pop();
  if (!last) return toast('Nothing to undo');
  try {
    await api(`/repos/${last.id}`, { method: 'PATCH', body: { status: last.from } });
    toast('Undone');
    if (LIST_VIEWS.includes(state.view)) { await loadList({ keepSel: true }); select(last.id, { scroll: true }); }
    refreshStatusSoonCounts();
  } catch (e) { fail(e); }
}

function refreshStatusSoonCounts() {
  api('/status').then((s) => {
    state.status = s;
    for (const k of ['inbox', 'tracked', 'dismissed']) setCount(k, s.counts[k]);
    setCount('activity', s.unseen_events, true);
    if (s.hub) {
      setCount('catalog', s.hub.catalog_staged, true);
      setCount('stories', s.hub.story_staged, true);
      setCount('sources', s.hub.sources?.enabled);
    }
  }).catch(() => {});
}

async function addRepoPrompt() {
  const name = prompt('Repo to track (owner/name or a GitHub link):');
  if (!name) return;
  try {
    const repo = await api('/repos/add', { method: 'POST', body: { full_name: name } });
    toast(`Tracking ${repo.full_name}`);
    if (state.view === 'tracked') { await loadList(); select(repo.id, { scroll: true }); }
    refreshStatusSoonCounts();
  } catch (e) { fail(e); }
}

// ---------------------------------------------------------------------------
// Detail pane
// ---------------------------------------------------------------------------
function renderBlank() {
  state.detail = null;
  detail.innerHTML = `<div class="blank"><div>
    <p>Select a repo to see its README, history and notes.</p>
    <div class="keys">
      <span class="face a">A</span><span>Track</span>
      <span class="face b">B</span><span>Dismiss</span>
      <span><span class="kbd">J</span> <span class="kbd">K</span></span><span>Next and previous</span>
      <span><span class="kbd">?</span></span><span>All shortcuts</span>
    </div></div></div>`;
}

let detailReq = 0;
async function showDetail(id) {
  const req = ++detailReq;
  let d;
  try { d = await api(`/repos/${id}`); } catch (e) { return fail(e); }
  if (req !== detailReq) return;
  state.detail = d;
  if (!['readme', 'activity'].includes(state.tab)) state.tab = 'readme';
  const unseen = d.events.filter((e) => !e.seen).length;
  if (d.status === 'tracked' && unseen) state.tab = 'activity';
  else if (d.status !== 'tracked') state.tab = state.tab === 'activity' && d.events.length ? 'activity' : 'readme';
  const delta = d.star_history.length ? d.stars - d.star_history[0].stars : 0;
  detail.innerHTML = `
    <div class="head">
      <button class="btn small back" id="back">Back to list</button>
      <div class="title">
        <img src="${esc(d.avatar_url)}&s=96" alt="">
        <div>
          <h2><a href="${esc(d.html_url)}" target="_blank" rel="noopener"><span class="owner">${esc(d.owner)}/</span>${esc(d.name)}</a></h2>
          <div class="sub">Created ${esc(ago(d.gh_created_at))}, last push ${esc(ago(d.gh_pushed_at))}${d.language ? `, ${esc(d.language)}` : ''}${d.license && d.license !== 'NOASSERTION' ? `, ${esc(d.license)}` : ''}</div>
        </div>
      </div>
      ${d.description ? `<p class="desc">${esc(d.description)}</p>` : ''}
      <div class="facts">
        <span class="stars"><b>★ ${fmt.format(d.stars)}</b>${delta > 0 ? ` (+${fmt.format(delta)} since ${esc(new Date(d.star_history[0].day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))})` : ''}</span>
        <span><b>${fmt.format(d.forks)}</b> forks</span>
        <span><b>${fmt.format(d.open_issues)}</b> open issues</span>
        ${d.latest_release_tag ? `<span>Latest release <b>${esc(d.latest_release_tag)}</b>${d.latest_release_at ? ` ${esc(ago(d.latest_release_at))}` : ''}</span>` : ''}
        ${d.archived ? '<span><b>Archived</b></span>' : ''}
      </div>
      ${sparkline(d.star_history)}
      ${d.topics.length || d.keywords.length ? `<div class="tags" style="display:flex;flex-wrap:wrap;gap:6px">
        ${d.keywords.map((k) => `<a class="pill match" href="#inbox?keyword=${k.id}" title="Matched keyword">${esc(k.query)}</a>`).join('')}
        ${d.topics.slice(0, 14).map((t) => `<span class="pill">${esc(t)}</span>`).join('')}</div>` : ''}
      <div class="actions">
        <button class="act a${d.status === 'tracked' ? ' on' : ''}" id="dTrack"><span class="face a">A</span>${d.status === 'tracked' ? 'Tracking' : 'Track'}</button>
        <button class="act b${d.status === 'dismissed' ? ' on' : ''}" id="dDismiss"><span class="face b">B</span>${d.status === 'dismissed' ? 'Dismissed' : 'Dismiss'}</button>
        ${d.status !== 'inbox' ? '<button class="btn small" id="dInbox">Back to inbox</button>' : ''}
        <span class="spacer"></span>
        ${d.homepage ? `<a class="btn small ghost" href="${esc(d.homepage)}" target="_blank" rel="noopener">Homepage</a>` : ''}
        ${d.status === 'tracked' ? '<button class="btn small ghost" id="dCheck" title="Check this repo for updates now">Check now</button>' : ''}
        <button class="btn small ghost danger" id="dBlock" title="Dismiss everything from ${esc(d.owner)} and never show them again">Block ${esc(d.owner)}</button>
      </div>
      <div class="notes">
        <label class="sr-only" for="notes">Notes</label>
        <textarea id="notes" placeholder="Notes: why it matters, which device, article idea…">${esc(d.notes)}</textarea>
        <div class="saved" id="notesSaved"></div>
      </div>
    </div>
    <div class="tabs" role="tablist">
      <button role="tab" data-tab="readme" aria-selected="${state.tab === 'readme'}">README</button>
      <button role="tab" data-tab="activity" aria-selected="${state.tab === 'activity'}">History${d.events.length ? ` (${d.events.length})` : ''}</button>
    </div>
    <div class="pane" id="pane"></div>`;

  $('#back').onclick = () => app.classList.remove('show-detail');
  $('#dTrack').onclick = () => triage(d.id, d.status === 'tracked' ? 'inbox' : 'tracked');
  $('#dDismiss').onclick = () => triage(d.id, d.status === 'dismissed' ? 'inbox' : 'dismissed');
  if ($('#dInbox')) $('#dInbox').onclick = () => triage(d.id, 'inbox');
  if ($('#dCheck')) $('#dCheck').onclick = async (e) => {
    e.target.disabled = true;
    try { const r = await api(`/repos/${d.id}/check`, { method: 'POST' }); toast(r.events ? `${r.events} new update${r.events > 1 ? 's' : ''}` : 'No changes since the last check'); showDetail(d.id); }
    catch (err) { fail(err); e.target.disabled = false; }
  };
  $('#dBlock').onclick = async () => {
    if (!confirm(`Dismiss every inbox repo from ${d.owner} and skip them in future checks?`)) return;
    try { const r = await api('/owners/block', { method: 'POST', body: { owner: d.owner } }); toast(`Blocked ${d.owner}, dismissed ${r.dismissed}`); if (LIST_VIEWS.includes(state.view)) loadList(); refreshStatusSoonCounts(); }
    catch (err) { fail(err); }
  };
  let nt;
  $('#notes').oninput = (e) => {
    clearTimeout(nt);
    $('#notesSaved').textContent = '';
    nt = setTimeout(async () => {
      try { await api(`/repos/${d.id}`, { method: 'PATCH', body: { notes: e.target.value } }); $('#notesSaved').textContent = 'Saved'; d.notes = e.target.value; }
      catch (err) { fail(err); }
    }, 600);
  };
  $$('.tabs button').forEach((b) => (b.onclick = () => { state.tab = b.dataset.tab; $$('.tabs button').forEach((x) => x.setAttribute('aria-selected', x === b)); renderPane(); }));
  renderPane();
}

function sparkline(hist) {
  if (!hist || hist.length < 2 || hist[0].stars === hist[hist.length - 1].stars) return '';
  const w = 220, h = 30;
  const vals = hist.map((p) => p.stars);
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const pts = vals.map((v, i) => `${(i / (vals.length - 1)) * w},${h - 3 - ((v - min) / span) * (h - 6)}`).join(' ');
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="Stars over the last ${hist.length} days, ${min} to ${max}">
    <polyline points="${pts}" fill="none" stroke="var(--gold)" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
}

async function renderPane() {
  const d = state.detail;
  const pane = $('#pane');
  if (!d || !pane) return;
  if (state.tab === 'activity') {
    if (!d.events.length) {
      pane.innerHTML = `<p class="hint" style="color:var(--muted)">${d.status === 'tracked'
        ? 'No updates yet. Releases, tags, commits, README edits and star spikes will show up here.'
        : 'Track this repo to follow its releases, commits and README changes.'}</p>`;
      return;
    }
    const unseen = d.events.some((e) => !e.seen);
    pane.innerHTML = `${unseen ? '<button class="btn small" id="seenRepo" style="margin-bottom:8px">Mark all as seen</button>' : ''}
      <ul class="timeline">${d.events.map((e) => `<li>
        <span class="ico" aria-hidden="true">${EVENT_ICONS[e.type] || '•'}</span>
        <div><div class="t${e.seen ? ' seen' : ''}">${e.url ? `<a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.title)}</a>` : esc(e.title)}</div>
        ${e.body ? `<div class="b">${esc(e.body)}</div>` : ''}</div>
        <span class="when">${esc(ago(e.updated_at || e.created_at))}</span></li>`).join('')}</ul>`;
    if ($('#seenRepo')) $('#seenRepo').onclick = async () => { await api('/events/seen', { method: 'POST', body: { repo_id: d.id } }); showDetail(d.id); refreshStatusSoonCounts(); };
    return;
  }
  pane.innerHTML = `<p style="color:var(--muted)">Loading README…</p>`;
  try {
    const { html } = await api(`/repos/${d.id}/readme`);
    if (state.detail?.id !== d.id || state.tab !== 'readme') return;
    if (!html) { pane.innerHTML = `<p style="color:var(--muted)">This repo has no README.</p>`; return; }
    const doc = `<!doctype html><html><head><meta charset="utf-8">
      <base href="https://github.com/${esc(d.full_name)}/raw/HEAD/" target="_blank">
      <style>
        body{font:15px/1.55 -apple-system,'Segoe UI',system-ui,sans-serif;color:#1f2330;margin:0;padding:20px 24px;word-wrap:break-word}
        img{max-width:100%;height:auto} pre{background:#f3f2f8;padding:12px;border-radius:6px;overflow:auto;font-size:13px}
        code{background:#f3f2f8;padding:1px 4px;border-radius:3px;font-size:13px} pre code{background:none;padding:0}
        a{color:#4f4bd6} table{border-collapse:collapse} td,th{border:1px solid #ddd;padding:4px 8px}
        h1,h2{border-bottom:1px solid #e5e4ee;padding-bottom:4px} blockquote{color:#666;border-left:3px solid #ddd;margin-left:0;padding-left:12px}
        .anchor,.octicon{display:none}
      </style></head><body>${html}</body></html>`;
    pane.innerHTML = `<iframe class="readme" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" title="README of ${esc(d.full_name)}"></iframe>`;
    const frame = $('iframe', pane);
    frame.srcdoc = doc;
    frame.onload = () => {
      const fit = () => { try { frame.style.height = `${frame.contentDocument.documentElement.scrollHeight + 4}px`; } catch { /* cross-origin */ } };
      fit();
      $$('img', frame.contentDocument).forEach((img) => img.addEventListener('load', fit));
    };
  } catch (e) {
    pane.innerHTML = `<p style="color:var(--muted)">Couldn't load the README: ${esc(e.message)}. <a href="${esc(d.html_url)}" target="_blank" rel="noopener">Open it on GitHub</a>.</p>`;
  }
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------
async function loadEvents() {
  const f = state.eventFilter;
  const typeOpts = Object.entries(EVENT_NAMES).map(([k, v]) => `<option value="${k}" ${f.type === k ? 'selected' : ''}>${v}</option>`).join('');
  main.innerHTML = `
    <div class="toolbar"><h1>Activity<span class="total" id="total"></span></h1>
      <button class="btn small" id="allSeen">Mark all as seen</button>
      <button class="btn small ghost" id="helpBtn">Shortcuts</button></div>
    <div class="filters">
      <select class="select" id="fType" aria-label="Update type"><option value="">All updates</option>${typeOpts}</select>
      <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" class="switch" id="fUnseen" ${f.unseen ? 'checked' : ''}> Unseen only</label>
    </div>
    <div class="list" id="list"></div>`;
  $('#fType').onchange = (e) => { f.type = e.target.value; loadEvents(); };
  $('#fUnseen').onchange = (e) => { f.unseen = e.target.checked; loadEvents(); };
  $('#helpBtn').onclick = () => $('#help').showModal();
  $('#allSeen').onclick = async () => { await api('/events/seen', { method: 'POST', body: { all: true } }); toast('Marked everything as seen'); refreshStatusSoonCounts(); loadEvents(); };
  const params = new URLSearchParams({ limit: 300 });
  if (f.type) params.set('type', f.type);
  if (f.unseen) params.set('seen', '0');
  try {
    const res = await api(`/events?${params}`);
    state.events = res.items.filter((e) => e.repo_status !== 'dismissed');
    state.eventsTotal = res.total;
    renderEvents();
  } catch (e) { fail(e); }
}

function renderEvents() {
  const list = $('#list');
  $('#total').textContent = state.events.length ? fmt.format(state.events.length) : '';
  if (!state.events.length) {
    list.innerHTML = `<div class="empty"><h2>${state.eventFilter.unseen ? 'All caught up' : 'No updates yet'}</h2>
      <p>Releases, tags, commits, README edits, description changes and star spikes on tracked repos show up here.${state.status && !state.status.github.token ? ' Add a GitHub token in Settings to turn on update checks.' : ''}</p></div>`;
    renderBlank();
    return;
  }
  let lastDay = '';
  list.innerHTML = state.events.map((e) => {
    const day = dayLabel(e.updated_at || e.created_at);
    const head = day !== lastDay ? `<div class="day">${esc(day)}</div>` : '';
    lastDay = day;
    return `${head}<div class="event${e.seen ? ' seen' : ''}${e.id === state.selEventId ? ' sel' : ''}" data-id="${e.id}" data-repo="${e.repo_id}">
      <span class="ico" aria-hidden="true">${EVENT_ICONS[e.type] || '•'}</span>
      <div><div class="t">${esc(e.title)}</div>${e.body ? `<div class="b">${esc(e.body)}</div>` : ''}</div>
      <span class="when">${esc(new Date(e.updated_at || e.created_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }))}</span></div>`;
  }).join('');
  list.onclick = (ev) => { const el = ev.target.closest('.event'); if (el) selectEvent(Number(el.dataset.id)); app.classList.add('show-detail'); };
  if (!state.events.some((e) => e.id === state.selEventId)) selectEvent(state.events[0].id);
}

async function selectEvent(id, { scroll = false } = {}) {
  state.selEventId = id;
  const ev = state.events.find((e) => e.id === id);
  $$('.event').forEach((el) => el.classList.toggle('sel', Number(el.dataset.id) === id));
  if (scroll) $(`.event[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
  if (!ev) return;
  state.tab = 'activity';
  showDetail(ev.repo_id);
  if (!ev.seen) {
    ev.seen = true;
    $(`.event[data-id="${id}"]`)?.classList.add('seen');
    api('/events/seen', { method: 'POST', body: { ids: [id] } }).then(refreshStatusSoonCounts).catch(() => {});
  }
}
function moveEvent(delta) {
  const i = state.events.findIndex((e) => e.id === state.selEventId);
  const next = state.events[Math.max(0, Math.min(state.events.length - 1, (i < 0 ? 0 : i + delta)))];
  if (next) selectEvent(next.id, { scroll: true });
}

// ---------------------------------------------------------------------------
// Keywords
// ---------------------------------------------------------------------------
async function loadKeywords() {
  main.innerHTML = `<div class="page"><p style="color:var(--muted)">Loading…</p></div>`;
  try { state.keywords = await api('/keywords'); } catch (e) { return fail(e); }
  renderKeywords();
}

function renderKeywords() {
  const groups = new Map();
  for (const k of state.keywords) {
    const g = k.label || 'Ungrouped';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(k);
  }
  const labels = [...groups.keys()].filter((l) => l !== 'Ungrouped');
  main.innerHTML = `<div class="page">
    <h2>Keywords</h2>
    <p class="hint">Each keyword is a GitHub repository search. Plain words match a repo's name, description and topics.
      You can also use <code>topic:emulator</code>, <code>language:kotlin</code>, <code>user:someone</code>, <code>"exact phrase"</code>,
      <code>in:readme</code> and <code>OR</code>. Every check looks for repos created since the last check, plus older repos pushed
      since then that meet the minimum star count in Settings.</p>
    <form class="kw-add" id="kwAdd">
      <label class="sr-only" for="kwNew">New keywords, one per line</label>
      <textarea class="input" id="kwNew" rows="1" placeholder="Add keywords, one per line"></textarea>
      <input class="input" id="kwLabel" list="kwLabels" placeholder="Group (optional)">
      <datalist id="kwLabels">${labels.map((l) => `<option value="${esc(l)}">`).join('')}</datalist>
      <button class="btn primary">Add</button>
    </form>
    ${[...groups.entries()].map(([g, ks]) => `<div class="kw-group"><h3>${esc(g)}</h3>${ks.map(kwRow).join('')}</div>`).join('')}
    ${state.keywords.length ? '' : '<div class="empty"><h2>No keywords yet</h2><p>Add a few above. The next check will fill your inbox.</p></div>'}
  </div>`;

  $('#kwAdd').onsubmit = async (e) => {
    e.preventDefault();
    const queries = $('#kwNew').value.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!queries.length) return;
    try {
      const r = await api('/keywords', { method: 'POST', body: { queries, label: $('#kwLabel').value.trim() || null } });
      toast(r.added ? `Added ${r.added} keyword${r.added > 1 ? 's' : ''}. They'll be searched on the next check.` : 'Those keywords already exist');
      loadKeywords();
    } catch (err) { fail(err); }
  };
  $('#kwNew').onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('#kwAdd').requestSubmit(); };

  main.querySelector('.page').onclick = async (e) => {
    const row = e.target.closest('.kw');
    if (!row) return;
    const id = Number(row.dataset.id);
    const k = state.keywords.find((x) => x.id === id);
    const op = e.target.closest('[data-op]')?.dataset.op;
    try {
      if (op === 'delete') {
        if (!confirm(`Delete “${k.query}”? Repos it found stay where they are.`)) return;
        await api(`/keywords/${id}`, { method: 'DELETE' });
        state.keywords = state.keywords.filter((x) => x.id !== id);
        renderKeywords();
      } else if (op === 'edit') {
        const q = row.querySelector('.q');
        q.innerHTML = `<input class="input" value="${esc(k.query)}" aria-label="Keyword query">`;
        const input = $('input', q);
        input.focus(); input.select();
        const save = async () => {
          const val = input.value.trim();
          if (val && val !== k.query) { Object.assign(k, await api(`/keywords/${id}`, { method: 'PATCH', body: { query: val } })); toast('Saved. The new search runs on the next check.'); }
          renderKeywords();
        };
        input.onkeydown = (ev) => { if (ev.key === 'Enter') save(); if (ev.key === 'Escape') renderKeywords(); };
        input.onblur = save;
      } else if (op === 'preview') {
        e.target.disabled = true;
        e.target.textContent = 'Searching…';
        const p = await api('/keywords/preview', { method: 'POST', body: { query: k.query } });
        row.querySelector('.kw-preview')?.remove();
        row.insertAdjacentHTML('beforeend', `<div class="kw-preview">${fmt.format(p.total_recently_active)} repos pushed in the last 30 days match. Top by stars:
          <ul>${p.sample.map((s) => `<li><a href="${esc(s.html_url)}" target="_blank" rel="noopener">${esc(s.full_name)}</a> ★ ${fmt.format(s.stars)}</li>`).join('') || '<li>None</li>'}</ul></div>`);
        e.target.disabled = false;
        e.target.textContent = 'Preview';
      }
    } catch (err) { fail(err); e.target.disabled = false; }
  };
  main.querySelector('.page').onchange = async (e) => {
    if (!e.target.matches('.switch')) return;
    const id = Number(e.target.closest('.kw').dataset.id);
    try {
      await api(`/keywords/${id}`, { method: 'PATCH', body: { enabled: e.target.checked } });
      state.keywords.find((x) => x.id === id).enabled = e.target.checked ? 1 : 0;
      e.target.closest('.kw').classList.toggle('off', !e.target.checked);
    } catch (err) { fail(err); }
  };
}

function kwRow(k) {
  return `<div class="kw${k.enabled ? '' : ' off'}" data-id="${k.id}">
    <input type="checkbox" class="switch" ${k.enabled ? 'checked' : ''} aria-label="Search for ${esc(k.query)}">
    <div class="q">${esc(k.query)}</div>
    <div class="nums lbl">${k.inbox_count ? `<a href="#inbox?keyword=${k.id}"><b>${k.inbox_count}</b> in inbox</a>` : '<span>0 in inbox</span>'}${k.tracked_count ? `<br><b>${k.tracked_count}</b> tracked` : ''}</div>
    <div class="nums">${k.last_run_at ? `Last check found <b>${k.last_new_count + k.last_active_count}</b>` : 'Not searched yet'}</div>
    <div class="ops">
      <button class="btn small ghost" data-op="preview">Preview</button>
      <button class="btn small ghost" data-op="edit">Edit</button>
      <button class="btn small ghost danger" data-op="delete">Delete</button>
    </div></div>`;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
const SETTINGS_FORM = [
  ['GitHub', [
    ['github_token', 'Access token', 'A fine-grained token with read access to public repos. Needed for update checks and faster searches.', 'secret'],
  ]],
  ['Discord (4-Channel Hub & Announcement Ingest)', [
    ['discord_bot_token', 'Bot token', 'Lets the bot post interactive Publish / Claim / Track / Dismiss buttons. Outbound connection only.', 'secret'],
    ['discord_channel_id', '#repo-watch Channel ID (Default)', 'Main repo-watch channel ID (also used as fallback if specific channel IDs below are blank).', 'text'],
    ['discord_catalog_channel_id', '#catalog-drafts Channel ID', 'Channel for handhelds.wtf software/port/emulator/CFW draft cards with [Publish to WTF].', 'text'],
    ['discord_story_channel_id', '#story-pitches Channel ID', 'Channel for retrohandhelds.gg story pitches with [Claim Story] and [Save to Backlog].', 'text'],
    ['discord_qa_channel_id', '#qa-alerts Channel ID', 'Channel for non-trivial device QA & scraper exhaustion alerts.', 'text'],
    ['discord_ingest_channel_ids', 'Announcement Ingest Channel IDs', 'Comma-separated Discord channel IDs (e.g. followed CFW/OEM announcements) to ingest as live signals.', 'text'],
    ['discord_webhook_url', 'Webhook URL (optional fallback)', 'Use instead of a bot for plain embeds without buttons.', 'secret'],
    ['dashboard_url', 'Dashboard address', 'Used for links in Discord, for example http://zimaos.local:8642', 'text'],
    ['discord_high_score_threshold', 'Immediate alert score (≥)', 'Clusters scoring at or above this alert immediately; lower qualifying items roll into the daily digest.', 'number'],
    ['discord_medium_score_threshold', 'Daily digest min score (≥)', 'Minimum score to include in the daily digest and auto-stage.', 'number'],
    ['discord_digest_hour', 'Daily digest hour (0–23)', 'Local hour of day to post the medium-priority digest.', 'number'],
    ['discord_digest_threshold', 'Repo digest above', 'More than this many raw GitHub repos/events in one check become a summary.', 'number'],
    ['discord_notify_events', 'Post these repo updates', 'Updates on tracked repos sent to #repo-watch.', 'events'],
  ]],
  ['LLM Dual-Axis Scorer (Gemini Flash Default)', [
    ['llm_provider', 'Provider', 'gemini (default), openai_compatible (OpenAI/OpenRouter/Ollama), anthropic, or heuristic_only.', 'select:gemini,openai_compatible,anthropic,heuristic_only'],
    ['llm_api_key', 'API key', 'GEMINI_API_KEY / LLM_API_KEY. Leave empty to use the built-in zero-cost heuristic scorer.', 'secret'],
    ['llm_model', 'Model', 'Default: gemini-2.5-flash (fast & low-cost for triage/clustering).', 'text'],
    ['llm_base_url', 'Custom Base URL (optional)', 'Only for openai_compatible providers (e.g. http://ollama:11434/v1).', 'text'],
  ]],
  ['handhelds.wtf Supabase Staging & Auto-Publish', [
    ['wtf_supabase_url', 'Supabase Project URL', 'e.g. https://xxxx.supabase.co', 'text'],
    ['wtf_supabase_service_key', 'Secret / Service Role Key', 'Supabase Secret key (sb_secret_...) or legacy service_role JWT — not the publishable/anon key.', 'secret'],
    ['wtf_admin_url', 'Admin Panel URL', 'Used for the [Edit in Admin] button (default: https://handhelds.wtf/admin).', 'text'],
    ['wtf_auto_stage_min_score', 'Auto-stage min score', 'Clusters scoring at or above this automatically upsert into discovery_candidates.', 'number'],
    ['wtf_auto_publish_verified_feeds', 'Auto-update listed releases', 'Automatically update version tags on already-listed handhelds.wtf entries when tracked repos publish stable releases.', 'bool'],
  ]],
  ['Bluesky Adapter (Free App Password for Keyword Search)', [
    ['bsky_identifier', 'Bluesky Handle', 'e.g. yourname.bsky.social. Needed for keyword search sources; author handle feeds work without login.', 'text'],
    ['bsky_app_password', 'Bluesky App Password', 'Free from Bluesky → Settings → Privacy & Security → App Passwords.', 'secret'],
    ['bsky_pds_url', 'PDS Host (optional)', 'Leave as https://bsky.social unless you self-host a Bluesky PDS.', 'text'],
  ]],
  ['X / Twitter Adapter (Optional)', [
    ['x_bearer_token', 'X API v2 Bearer Token', 'Optional. Used for recent search queries on X.', 'secret'],
    ['x_rss_bridge_url', 'RSS Bridge Base URL', 'Optional fallback (e.g. http://<zimaos-ip>:1200/twitter/user) when no X API token is set.', 'text'],
  ]],
  ['Discovery', [
    ['poll_interval_minutes', 'Check every (minutes)', 'How often to poll GitHub keywords, tracked repos, and pluggable sources.', 'number'],
    ['new_lookback_days', 'New repos: first look back (days)', 'For a new keyword, how far back to look for newly created repos.', 'number'],
    ['active_lookback_days', 'Active repos: first look back (days)', 'For a new keyword, how far back to look for recent pushes.', 'number'],
    ['new_min_stars', 'New repos: minimum stars', 'Brand-new repos usually have none, so 0 shows everything.', 'number'],
    ['active_min_stars', 'Active repos: minimum stars', 'Older repos that were pushed recently must have at least this many stars.', 'number'],
    ['max_pages', 'Results per search (×100)', 'GitHub returns 100 per page. 2 means up to 200 per keyword per check.', 'number'],
    ['include_forks', 'Include forks', 'Forks are skipped unless this is on.', 'bool'],
    ['blocked_owners', 'Blocked owners', 'Comma-separated GitHub users or orgs that never reach the inbox.', 'textarea'],
  ]],
  ['Updates on tracked repos', [
    ['push_merge_hours', 'Group commits within (hours)', 'Pushes to the same repo inside this window become one update.', 'number'],
    ['star_window_days', 'Star spike window (days)', '', 'number'],
    ['star_spike_min', 'Star spike: at least', 'Stars gained inside the window.', 'number'],
    ['star_spike_pct', 'Star spike: and at least (%)', 'Growth relative to the start of the window. 0 turns this check off.', 'number'],
  ]],
];

async function loadSettings() {
  main.innerHTML = `<div class="page"><p style="color:var(--muted)">Loading…</p></div>`;
  let s, runs;
  try { [s, runs] = await Promise.all([api('/settings'), api('/runs')]); } catch (e) { return fail(e); }
  const field = ([key, label, help, type]) => {
    const v = s[key];
    let input;
    if (type === 'secret') {
      input = `<input class="input" type="password" autocomplete="off" data-key="${key}" placeholder="${v?.set ? 'Paste a new value to replace it' : 'Not set'}">
        <span class="secret-state">${v?.set ? `Set (${esc(v.hint)})${v.from_env ? ' from the container environment' : ''}` : ''}</span>
        ${v?.set && !v.from_env ? `<button type="button" class="btn small ghost danger" data-clear="${key}">Remove</button>` : ''}`;
    } else if (type === 'bool') {
      input = `<input type="checkbox" class="switch" data-key="${key}" ${v === 'true' ? 'checked' : ''}>`;
    } else if (type === 'textarea') {
      input = `<textarea class="input" data-key="${key}" rows="2" style="flex:1 1 100%">${esc(v)}</textarea>`;
    } else if (type === 'events') {
      const on = new Set(String(v).split(',').map((x) => x.trim()));
      input = `<div class="checks" data-key="${key}" data-type="events">${Object.entries(EVENT_NAMES).map(([k, n]) =>
        `<label><input type="checkbox" value="${k}" ${on.has(k) ? 'checked' : ''}> ${n}</label>`).join('')}</div>`;
    } else if (String(type).startsWith('select:')) {
      const opts = type.slice(7).split(',');
      input = `<select class="select" data-key="${key}">${opts.map((o) => `<option value="${esc(o)}" ${v === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
    } else {
      input = `<input class="input" type="${type === 'number' ? 'number' : 'text'}" min="0" data-key="${key}" value="${esc(v)}">`;
    }
    return `<label>${esc(label)}${help ? `<small>${esc(help)}</small>` : ''}</label><div class="field">${input}</div>`;
  };
  const st = state.status;
  main.innerHTML = `<div class="page">
    <form id="settingsForm">
      ${SETTINGS_FORM.map(([title, fields]) => `<h2>${title}</h2>
        ${title.startsWith('Discord') ? `<p class="hint">${st?.discord.mode === 'bot' ? (st.discord.connected ? `Connected as ${esc(st.discord.user)}.` : `Bot is offline${st.discord.error ? `: ${esc(st.discord.error)}` : ''}.`) : st?.discord.mode === 'webhook' ? 'Posting through a webhook.' : 'Not connected.'}
          <button type="button" class="btn small" id="testDiscord">Test #repo-watch</button>
          <button type="button" class="btn small" id="testCatalog">Test #catalog-drafts</button>
          <button type="button" class="btn small" id="testStory">Test #story-pitches</button>
          <button type="button" class="btn small" id="testQa">Test #qa-alerts</button>
        </p>` : ''}
        ${title.startsWith('handhelds.wtf') ? `<p class="hint">${st?.wtf?.configured ? 'Connected to handhelds.wtf Supabase.' : 'Not configured yet.'}
          <button type="button" class="btn small" id="testWtf">Test Supabase connection</button>
        </p>` : ''}
        <div class="form">${fields.map(field).join('')}</div>`).join('')}
      <div class="savebar"><button class="btn primary">Save settings</button><span id="saveMsg" style="color:var(--muted)"></span></div>
    </form>
    <h2>Recent checks</h2>
    <table class="runs"><thead><tr><th>Started</th><th>Trigger</th><th>Result</th><th>Repos</th><th>Checked</th><th>Events</th><th>Signals</th><th>Clusters</th><th></th></tr></thead>
      <tbody>${runs.map((r) => `<tr><td>${esc(new Date(r.started_at).toLocaleString())}</td><td>${esc(r.trigger)}</td>
        <td>${r.status === 'ok' ? 'OK' : r.status === 'running' ? 'Running' : `<span style="color:var(--b)">${esc(r.error || 'Failed')}</span>`}</td>
        <td>${r.discovered}</td><td>${r.checked}</td><td>${r.events}</td><td>${r.signals_ingested || 0}</td><td>${r.clusters_updated || 0}</td><td><button class="btn small ghost" data-log="${r.id}">Log</button></td></tr>`).join('')
        || '<tr><td colspan="9" style="color:var(--muted)">No checks yet</td></tr>'}</tbody></table>
    <pre class="log" id="log" hidden></pre>
    <h2>Backup</h2>
    <p class="hint">Your keywords, pluggable sources, tracked repos, and cluster triage notes as JSON. The full database is <code>repo-radar.db</code> in the app's data folder.</p>
    <a class="btn small" href="/api/export" download="repo-radar-export.json">Download review state</a>
  </div>`;

  $('#settingsForm').onsubmit = async (e) => {
    e.preventDefault();
    const body = {};
    $$('[data-key]', e.target).forEach((el) => {
      const key = el.dataset.key;
      if (el.dataset.type === 'events') body[key] = $$('input:checked', el).map((c) => c.value).join(',');
      else if (el.type === 'checkbox') body[key] = el.checked ? 'true' : 'false';
      else if (el.type === 'password') { if (el.value.trim()) body[key] = el.value.trim(); }
      else body[key] = el.value;
    });
    try { await api('/settings', { method: 'PUT', body }); toast('Settings saved'); loadSettings(); refreshStatusSoonCounts(); }
    catch (err) { fail(err); }
  };
  $$('[data-clear]').forEach((b) => (b.onclick = async () => {
    try { await api('/settings', { method: 'PUT', body: { [b.dataset.clear]: '' } }); toast('Removed'); loadSettings(); } catch (err) { fail(err); }
  }));
  const wireTest = (id, channel) => {
    const el = $(id);
    if (!el) return;
    el.onclick = async (e) => {
      e.target.disabled = true;
      try { await api('/discord/test', { method: 'POST', body: { channel } }); toast(`Test message sent to ${channel}`); } catch (err) { fail(err); }
      e.target.disabled = false;
    };
  };
  wireTest('#testDiscord', 'watch');
  wireTest('#testCatalog', 'catalog');
  wireTest('#testStory', 'story');
  wireTest('#testQa', 'qa');
  if ($('#testWtf')) $('#testWtf').onclick = async (e) => {
    e.target.disabled = true;
    try { await api('/wtf/test', { method: 'POST' }); toast('handhelds.wtf Supabase connected!'); } catch (err) { fail(err); }
    e.target.disabled = false;
  };
  main.querySelector('.runs').onclick = async (e) => {
    const id = e.target.dataset.log;
    if (!id) return;
    const r = await api(`/runs/${id}`);
    const log = $('#log');
    log.hidden = false;
    log.textContent = r.log || '(empty)';
    log.scrollIntoView({ block: 'nearest' });
  };
}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------
let gPending = false;
document.addEventListener('keydown', (e) => {
  const t = e.target;
  const typing = t.matches('input, textarea, select') || t.isContentEditable;
  if (e.key === 'Escape') { if (typing) t.blur(); app.classList.remove('show-detail'); return; }
  if (typing || e.metaKey || e.ctrlKey || e.altKey || $('#help').open) return;
  const k = e.key.toLowerCase();
  if (gPending) {
    gPending = false;
    const dest = { c: 'catalog', p: 'stories', f: 'sources', i: 'inbox', t: 'tracked', a: 'activity', d: 'dismissed', k: 'keywords', s: 'settings' }[k];
    if (dest) { location.hash = dest; e.preventDefault(); }
    return;
  }
  const inClusters = state.view === 'catalog' || state.view === 'stories';
  if (inClusters) {
    if (k === 'j' || k === 'arrowdown') { hub.moveCluster(1, state.view); e.preventDefault(); return; }
    if (k === 'k' || k === 'arrowup') { hub.moveCluster(-1, state.view); e.preventDefault(); return; }
    if (['a', 'b', 'o', 'n'].includes(k)) { hub.triggerQuickAction(k); if (k === 'n') e.preventDefault(); return; }
    if (k === '/' && $('#cq')) { $('#cq').focus(); e.preventDefault(); return; }
    if (k === '?') { $('#help').showModal(); return; }
    if (k === 'g') { gPending = true; setTimeout(() => (gPending = false), 1200); return; }
    return;
  }
  const inList = LIST_VIEWS.includes(state.view) || state.view === 'activity';
  const id = state.view === 'activity' ? state.detail?.id : state.selId;
  switch (k) {
    case 'j': case 'arrowdown': if (inList) { move(1); e.preventDefault(); } break;
    case 'k': case 'arrowup': if (inList) { move(-1); e.preventDefault(); } break;
    case 'a': if (id) triage(id, 'tracked'); break;
    case 'b': case 'x': if (id) triage(id, 'dismissed'); break;
    case 'i': if (id) triage(id, 'inbox'); break;
    case 'o': if (state.detail) window.open(state.detail.html_url, '_blank', 'noopener'); break;
    case 'n': if ($('#notes')) { $('#notes').focus(); e.preventDefault(); } break;
    case 'u': undo(); break;
    case ' ': if (LIST_VIEWS.includes(state.view) && state.selId) { toggleSelected(state.selId, !state.selected.has(state.selId)); e.preventDefault(); } break;
    case '/': if ($('#q')) { $('#q').focus(); e.preventDefault(); } break;
    case '?': $('#help').showModal(); break;
    case 'g': gPending = true; setTimeout(() => (gPending = false), 1200); break;
    default:
  }
});

const hub = createHubViews({
  $, $$, esc, fmt, ago, api, toast, fail, app, main, detail, state, refreshStatusSoonCounts, renderBlank,
});

// ---------------------------------------------------------------------------
(async function init() {
  renderBlank();
  refreshStatus();
  route();
})();
