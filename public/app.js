const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtSize = (b) => {
  if (!b) return '0';
  const u = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let i = 0;
  while (b >= 1000 && i < u.length - 1) { b /= 1000; i++; }
  return `${b.toFixed(b >= 100 || i < 3 ? 0 : 1)} ${u[i]}`;
};
const fmtAge = (d) => (d == null ? '—' : d < 1 ? "aujourd'hui" : d < 60 ? `${d} j` : d < 730 ? `${Math.round(d / 30)} mois` : `${Math.round(d / 365)} ans`);
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString('fr-FR') : '');

const WATCH = {
  never: ['Jamais regardé', 'w-never'],
  partial: ['Commencé', 'w-partial'],
  watched: ['Terminé', 'w-watched'],
  unknown: ['Inconnu', 'w-unknown'],
};
const KIND = { series: 'Série', movie: 'Film', torrent: 'Torrent' };
const WATCH_ORDER = { never: 0, partial: 1, unknown: 2, watched: 3 };

let status = null;
let data = null;
let selected = new Set();
let sort = { key: 'size', dir: -1 };

async function api(path, opts) {
  const res = await fetch(path, opts);
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

async function load(refresh = false) {
  $('#refreshBtn').disabled = true;
  $('#refreshBtn').textContent = 'Chargement…';
  try {
    status = await api('/api/status');
    if (!status.configured) {
      data = { items: [], errors: {}, used: 0, space: null };
      renderHeader();
      render();
      openSettings(true);
      return;
    }
    data = await api('/api/overview' + (refresh ? '?refresh=1' : ''));
    const keys = new Set(data.items.map((i) => i.key));
    selected = new Set([...selected].filter((k) => keys.has(k)));
    for (const k of [...expanded]) if (!keys.has(k)) expanded.delete(k);
    for (const k of [...epSel.keys()]) if (!keys.has(k)) epSel.delete(k);
    if (refresh) details.clear();
    renderHeader();
    render();
    // Recharge le détail des séries dépliées
    for (const k of expanded) if (!details.get(k)?.seasons) loadDetail(k);
  } catch (e) {
    $('#errors').innerHTML = `<div class="error">Erreur : ${esc(e.message)}</div>`;
  } finally {
    $('#refreshBtn').disabled = false;
    $('#refreshBtn').textContent = 'Actualiser';
  }
}

function renderHeader() {
  const b = [];
  if (status.mock) b.push('<span class="badge demo">Démo : données fictives</span>');
  $('#modeBadges').innerHTML = b.join('');
  renderMode();

  const off = Object.entries(status.services).filter(([, v]) => !v).map(([k]) => k);
  const errs = Object.entries(data.errors).map(([k, v]) => `<div class="error"><b>${esc(k)}</b> : ${esc(v)}</div>`);
  if (off.length && status.configured) errs.push(`<div class="info">Non configuré : ${off.map(esc).join(', ')}. Les informations correspondantes manqueront.</div>`);
  $('#errors').innerHTML = errs.join('');

  const items = data.items;
  const never = items.filter((i) => i.watch === 'never');
  const optim = items.reduce((s, i) => s + i.estSaving, 0);
  $('#stats').innerHTML = `
    <div><b>${items.length}</b><span>contenus</span></div>
    <div><b>${fmtSize(never.reduce((s, i) => s + i.size, 0))}</b><span>jamais regardés</span></div>
    <div><b>${fmtSize(optim)}</b><span>gain possible H.265</span></div>`;
}

function renderMode() {
  document.querySelectorAll('.mode-switch button').forEach((b) => {
    const on = (b.dataset.mode === 'sim') === status.dryRun;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on);
  });
  document.body.classList.toggle('real-mode', !status.dryRun);
}

async function setMode(dryRun) {
  const r = await api('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-By': 'seedbox-manager' },
    body: JSON.stringify({ dryRun }),
  });
  status.dryRun = r.dryRun;
  renderMode();
  pollQueue();
}

document.querySelectorAll('.mode-switch button').forEach((b) => b.addEventListener('click', () => {
  const wantSim = b.dataset.mode === 'sim';
  if (wantSim === status.dryRun) return;
  if (wantSim) setMode(true).catch((e) => alert('Erreur : ' + e.message));
  else $('#modeDlg').showModal();
}));

$('#modeDlg').addEventListener('close', () => {
  if ($('#modeDlg').returnValue === 'ok') setMode(false).catch((e) => alert('Erreur : ' + e.message));
});

// ------------------------------------------------------------ Liste, onglets, épisodes

let typeFilter = '';
const expanded = new Set(); // séries dépliées
const details = new Map(); // clé -> détail des épisodes | { loading } | { error }
const epSel = new Map(); // clé -> { files: Set<fileId>, orphans: Set<hash> }

const selOf = (key) => {
  if (!epSel.has(key)) epSel.set(key, { files: new Set(), orphans: new Set() });
  return epSel.get(key);
};
const selCount = (s) => (s ? s.files.size + s.orphans.size : 0);

function filtered() {
  const q = $('#search').value.trim().toLowerCase();
  const w = $('#fWatch').value;
  const sug = $('#fSuggest').checked, opt = $('#fOptim').checked;
  const list = data.items.filter((i) =>
    (!q || i.title.toLowerCase().includes(q) || i.torrents.some((x) => x.name.toLowerCase().includes(q))) &&
    (!typeFilter || i.kind === typeFilter) && (!w || i.watch === w) &&
    (!sug || i.suggestDelete) && (!opt || i.estSaving > 0));
  const val = (i) => {
    if (sort.key === 'watch') return WATCH_ORDER[i.watch];
    if (sort.key === 'title') return i.title.toLowerCase();
    return i[sort.key] ?? -1;
  };
  return list.sort((a, b) => (val(a) > val(b) ? 1 : val(a) < val(b) ? -1 : 0) * sort.dir);
}

function renderTabs() {
  document.querySelectorAll('#typeTabs button').forEach((b) => {
    const t = b.dataset.type;
    const list = data.items.filter((i) => !t || i.kind === t);
    b.classList.toggle('on', t === typeFilter);
    b.querySelector('.n').textContent = `${list.length} · ${fmtSize(list.reduce((s, i) => s + i.size, 0))}`;
  });
}

function render() {
  const list = filtered();
  document.querySelectorAll('th[data-sort]').forEach((th) => {
    th.classList.toggle('sorted', th.dataset.sort === sort.key);
    th.dataset.dir = sort.dir > 0 ? '▲' : '▼';
  });

  $('#rows').innerHTML = list.length ? list.map((i) => row(i) + (expanded.has(i.key) ? detailRow(i) : '')).join('') :
    '<tr><td colspan="7" class="empty">Aucun contenu ne correspond aux filtres.</td></tr>';
  $('#checkAll').checked = list.length > 0 && list.every((i) => selected.has(i.key));
  renderTabs();
  updateSelection();
}

function row(i) {
  const [wl, wc] = WATCH[i.watch];
  const jf = i.jellyfin;
  const watchDetail = jf && jf.total > 1 ? `${jf.played}/${jf.total} ép.` : '';
  const last = jf?.lastPlayed ? `vu le ${fmtDate(jf.lastPlayed)}` : '';
  const tor = i.torrents.length
    ? `${i.ratio.toFixed(2)} · ${i.seedingDays} j${i.torrents.length > 1 ? ` <span class="muted">(${i.torrents.length} torrents)</span>` : ''}`
    : '<span class="muted">pas de torrent</span>';
  const codec = i.codecs.length ? i.codecs.join(', ') + (i.maxHeight ? ` · ${i.maxHeight}p` : '') : '—';
  const sub = i.kind === 'torrent'
    ? `<div class="sub">${esc(i.torrents[0].dir)}</div>`
    : i.torrents.length ? `<div class="sub" title="${esc(i.torrents.map((t) => t.name).join('\n'))}">${esc(i.torrents[0].name)}${i.torrents.length > 1 ? ' …' : ''}</div>` : '';
  const canExpand = i.kind === 'series' && i.arr?.app === 'sonarr';
  const nSel = selCount(epSel.get(i.key));
  return `<tr class="${selected.has(i.key) ? 'sel' : ''} ${expanded.has(i.key) ? 'expanded' : ''}" data-key="${esc(i.key)}">
    <td class="c-check"><input type="checkbox" ${selected.has(i.key) ? 'checked' : ''}></td>
    <td class="title">
      ${canExpand ? `<button type="button" class="exp ${expanded.has(i.key) ? 'open' : ''}" data-exp="${esc(i.key)}" title="Voir les saisons et épisodes">▸</button>` : '<span class="exp-space"></span>'}
      <span class="kind k-${i.kind}">${KIND[i.kind]}</span>
      ${esc(i.title)}${i.year ? ` <span class="muted">(${i.year})</span>` : ''}
      ${i.suggestDelete ? '<span class="pill">à supprimer ?</span>' : ''}
      ${nSel && !selected.has(i.key) ? `<span class="pill ep-pill">${nSel} élément(s) cochés</span>` : ''}
      ${sub}
    </td>
    <td class="num"><b>${fmtSize(i.size)}</b></td>
    <td><span class="wbadge ${wc}">${wl}</span> <span class="muted small">${esc(watchDetail)} ${esc(last)}</span></td>
    <td class="num">${fmtAge(i.ageDays)}</td>
    <td class="num">${tor}</td>
    <td class="num">${esc(codec)}${i.estSaving ? `<div class="gain">−${fmtSize(i.estSaving)}</div>` : ''}</td>
  </tr>`;
}

// Même calcul que le serveur : ce que libère réellement la sélection d'épisodes
function planEp(d, sel) {
  const rows = d.seasons.flatMap((s) => s.episodes).filter((r) => sel.files.has(r.fileId));
  const kept = new Set();
  const removed = [];
  for (const t of Object.values(d.torrents)) {
    const touched = t.fileIds.filter((id) => sel.files.has(id));
    if (!touched.length) continue;
    const allGone = t.fileIds.every((id) => sel.files.has(id)) && t.videoCount <= t.fileIds.length;
    if (allGone) removed.push(t); else kept.add(t.hash);
  }
  let freed = 0;
  const blocked = [];
  for (const r of rows) {
    if (!d.hardlinks || !r.torrents.some((h) => kept.has(h))) freed += r.size;
    else blocked.push(r);
  }
  for (const h of sel.orphans) freed += d.torrents[h]?.size || 0;
  return { rows, freed, blocked, keptPacks: [...kept].map((h) => d.torrents[h]), removed };
}

function torrentLabel(d, e) {
  if (!e.torrents.length) return '<span class="muted">pas de torrent</span>';
  const t = d.torrents[e.torrents[0]];
  const kind = t.videoCount > 1 ? `pack · ${t.videoCount} ép.` : 'torrent seul';
  return `<span title="${esc(t.name)}">${kind}</span> <span class="muted">· ${t.ratio.toFixed(2)}</span>`;
}

function detailRow(i) {
  const d = details.get(i.key);
  let content;
  if (!d || d.loading) content = '<div class="ep-panel muted">Chargement des épisodes…</div>';
  else if (d.error) content = `<div class="ep-panel"><div class="error">${esc(d.error)}</div></div>`;
  else content = episodePanel(i, d);
  return `<tr class="detail" data-detail="${esc(i.key)}"><td colspan="7">${content}</td></tr>`;
}

function episodePanel(i, d) {
  const sel = epSel.get(i.key) || { files: new Set(), orphans: new Set() };
  const all = d.seasons.flatMap((s) => s.episodes);
  const total = all.reduce((s, e) => s + e.size, 0);
  const watched = all.filter((e) => e.watch === 'watched').length;
  const packs = Object.values(d.torrents).filter((t) => t.videoCount > 1).length;
  const lockedBySeries = selected.has(i.key);

  const seasons = d.seasons.map((s) => {
    const allSel = s.episodes.every((e) => sel.files.has(e.fileId));
    const someSel = !allSel && s.episodes.some((e) => sel.files.has(e.fileId));
    return `<div class="season">
      <label class="season-head">
        <input type="checkbox" data-season="${s.season}" ${allSel ? 'checked' : ''} ${someSel ? 'data-partial="1"' : ''}>
        <b>${s.season === 0 ? 'Spéciaux' : `Saison ${s.season}`}</b>
        <span class="muted">${s.episodes.length} ép. · ${fmtSize(s.size)} · ${s.watched}/${s.episodes.length} vus</span>
      </label>
      <table class="eps"><tbody>${s.episodes.map((e) => {
        const [wl, wc] = WATCH[e.watch];
        const on = sel.files.has(e.fileId);
        return `<tr class="ep ${on ? 'sel' : ''}" data-ep="${e.fileId}">
          <td class="c-check"><input type="checkbox" ${on ? 'checked' : ''}></td>
          <td class="code">${esc(e.code)}</td>
          <td class="eptitle" title="${esc(e.path)}">${esc(e.title || '')}</td>
          <td class="num">${fmtSize(e.size)}</td>
          <td><span class="wbadge ${wc}">${wl}</span>${e.lastPlayed ? ` <span class="muted small">${fmtDate(e.lastPlayed)}</span>` : ''}</td>
          <td class="small">${esc(e.codec || '—')}${e.quality ? ` <span class="muted">· ${esc(e.quality)}</span>` : ''}</td>
          <td class="small">${torrentLabel(d, e)}</td>
        </tr>`;
      }).join('')}</tbody></table>
    </div>`;
  }).join('');

  const orphans = d.orphans.length ? `<div class="season">
      <div class="season-head"><b>Torrents sans épisode dans la bibliothèque</b>
        <span class="muted">import raté ou épisode déjà supprimé : ils occupent de la place pour rien</span></div>
      <table class="eps"><tbody>${d.orphans.map((t) => `<tr class="ep ${sel.orphans.has(t.hash) ? 'sel' : ''}" data-orphan="${t.hash}">
        <td class="c-check"><input type="checkbox" ${sel.orphans.has(t.hash) ? 'checked' : ''}></td>
        <td colspan="2" class="eptitle">${esc(t.name)}</td>
        <td class="num">${fmtSize(t.size)}</td>
        <td colspan="3" class="small muted">ratio ${t.ratio.toFixed(2)} · ${t.seedingDays} j de seed</td></tr>`).join('')}</tbody></table>
    </div>` : '';

  const plan = planEp(d, sel);
  const n = selCount(sel);
  const footer = n ? `<div class="ep-foot">
      <b>${n}</b> élément(s) coché(s) · libère <b>${fmtSize(plan.freed)}</b>
      ${plan.blocked.length ? `<div class="warn small">⚠ ${plan.blocked.length} épisode(s) font partie d'un pack qui continuera de seeder (${plan.keptPacks.map((t) => esc(t.name)).join(', ')}) : leur place ne sera libérée qu'en supprimant tous les épisodes du pack.</div>` : ''}
    </div>` : '';

  return `<div class="ep-panel ${lockedBySeries ? 'locked' : ''}">
    <div class="ep-head">
      <span>${all.length} épisode(s) · ${fmtSize(total)} · ${watched}/${all.length} vus${packs ? ` · ${packs} pack(s) de saison` : ''}</span>
      <span class="ep-bulk">Cocher :
        <button type="button" class="ghost small-btn" data-epbulk="watched">les vus</button>
        <button type="button" class="ghost small-btn" data-epbulk="all">tout</button>
        <button type="button" class="ghost small-btn" data-epbulk="none">rien</button>
      </span>
    </div>
    ${lockedBySeries ? '<div class="info small">La série entière est cochée : elle sera supprimée en totalité.</div>' : ''}
    ${seasons}${orphans}${footer}
  </div>`;
}

async function loadDetail(key) {
  details.set(key, { loading: true });
  render();
  try {
    const d = await api('/api/series/episodes?key=' + encodeURIComponent(key));
    details.set(key, d);
    // Retire de la sélection ce qui n'existe plus
    const s = epSel.get(key);
    if (s) {
      const ids = new Set(d.seasons.flatMap((x) => x.episodes.map((e) => e.fileId)));
      for (const f of s.files) if (!ids.has(f)) s.files.delete(f);
      for (const h of s.orphans) if (!d.orphans.some((o) => o.hash === h)) s.orphans.delete(h);
    }
  } catch (e) {
    details.set(key, { error: e.message });
  }
  render();
}

function updateSelection() {
  const items = data.items.filter((i) => selected.has(i.key));
  let size = items.reduce((s, i) => s + i.size, 0);
  let epCount = 0;
  for (const [key, sel] of epSel) {
    const d = details.get(key);
    if (selected.has(key) || !d?.seasons || !selCount(sel)) continue;
    epCount += selCount(sel);
    size += planEp(d, sel).freed;
  }
  // Espace réel du disque si Transmission le fournit, sinon estimation à partir des contenus
  const quota = data.space?.total || status.quotaBytes;
  const used = data.space?.total ? data.space.total - data.space.free : data.used;
  $('#usedTxt').textContent = fmtSize(used);
  $('#quotaTxt').textContent = fmtSize(quota);
  $('#freeTxt').textContent = data.space?.total
    ? `${fmtSize(data.space.free)} libres · dont ${fmtSize(data.used)} en torrents / Sonarr / Radarr, ${fmtSize(Math.max(0, used - data.used))} ailleurs${data.hiddenEmpty ? ` · ${data.hiddenEmpty} entrées sans fichier masquées` : ''}`
    : '';
  const usedPct = Math.min(100, (used / quota) * 100);
  const selPct = Math.min(usedPct, (size / quota) * 100);
  $('#gaugeUsed').style.width = `${usedPct - selPct}%`;
  $('#gaugeSel').style.width = `${selPct}%`;
  $('#gaugeUsed').classList.toggle('high', usedPct > 85);

  $('#actionBar').classList.toggle('hidden', !items.length && !epCount);
  const parts = [];
  if (items.length) parts.push(`<b>${items.length}</b> contenu(s)`);
  if (epCount) parts.push(`<b>${epCount}</b> épisode(s)/torrent(s)`);
  $('#selTxt').innerHTML = `${parts.join(' + ')} · <b>${fmtSize(size)}</b> libérés`;
  $('#optimizeBtn').disabled = !items.length;
  $('#optimizeBtn').title = items.length ? '' : "L'optimisation se fait par série ou film entier : coche la ligne de la série";
}

// ------------------------------------------------------------ Interactions

$('#rows').addEventListener('click', (e) => {
  const exp = e.target.closest('[data-exp]');
  if (exp) {
    const key = exp.dataset.exp;
    if (expanded.has(key)) expanded.delete(key);
    else {
      expanded.add(key);
      if (!details.get(key)?.seasons) { loadDetail(key); return; }
    }
    render();
    return;
  }

  const panel = e.target.closest('.ep-panel');
  if (panel) {
    const key = e.target.closest('tr.detail').dataset.detail;
    const d = details.get(key);
    if (!d?.seasons || selected.has(key)) return;
    const sel = selOf(key);
    const bulk = e.target.closest('[data-epbulk]');
    const ep = e.target.closest('tr[data-ep]');
    const orphan = e.target.closest('tr[data-orphan]');
    const all = d.seasons.flatMap((s) => s.episodes);
    if (bulk) {
      const mode = bulk.dataset.epbulk;
      sel.files.clear();
      if (mode === 'none') sel.orphans.clear();
      if (mode === 'all') { all.forEach((x) => sel.files.add(x.fileId)); d.orphans.forEach((o) => sel.orphans.add(o.hash)); }
      if (mode === 'watched') all.filter((x) => x.watch === 'watched').forEach((x) => sel.files.add(x.fileId));
    } else if (ep) {
      const id = Number(ep.dataset.ep);
      sel.files.has(id) ? sel.files.delete(id) : sel.files.add(id);
    } else if (orphan) {
      const h = orphan.dataset.orphan;
      sel.orphans.has(h) ? sel.orphans.delete(h) : sel.orphans.add(h);
    } else return;
    render();
    return;
  }

  const tr = e.target.closest('tr[data-key]');
  if (!tr) return;
  const key = tr.dataset.key;
  selected.has(key) ? selected.delete(key) : selected.add(key);
  render();
});

// Case d'une saison entière
$('#rows').addEventListener('change', (e) => {
  if (!e.target.matches('input[data-season]')) return;
  const key = e.target.closest('tr.detail').dataset.detail;
  const d = details.get(key);
  if (!d?.seasons) return;
  const sel = selOf(key);
  const s = d.seasons.find((x) => x.season === Number(e.target.dataset.season));
  s.episodes.forEach((x) => (e.target.checked ? sel.files.add(x.fileId) : sel.files.delete(x.fileId)));
  render();
});

$('#typeTabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-type]');
  if (!b) return;
  typeFilter = b.dataset.type;
  render();
});

$('#checkAll').addEventListener('change', (e) => {
  for (const i of filtered()) e.target.checked ? selected.add(i.key) : selected.delete(i.key);
  render();
});

document.querySelectorAll('th[data-sort]').forEach((th) => th.addEventListener('click', () => {
  const k = th.dataset.sort;
  sort = sort.key === k ? { key: k, dir: -sort.dir } : { key: k, dir: k === 'title' || k === 'watch' ? 1 : -1 };
  render();
}));

['#search', '#fWatch', '#fSuggest', '#fOptim'].forEach((s) => $(s).addEventListener('input', render));
$('#refreshBtn').addEventListener('click', () => load(true));
$('#clearSel').addEventListener('click', () => { selected.clear(); epSel.clear(); render(); });

// Sélection d'épisodes à envoyer (hors séries cochées en entier)
function episodeBatches() {
  const out = [];
  for (const [key, sel] of epSel) {
    const d = details.get(key);
    if (selected.has(key) || !d?.seasons || !selCount(sel)) continue;
    out.push({ key, d, sel, plan: planEp(d, sel) });
  }
  return out;
}

$('#deleteBtn').addEventListener('click', () => {
  const items = data.items.filter((i) => selected.has(i.key));
  const batches = episodeBatches();
  const size = items.reduce((s, i) => s + i.size, 0) + batches.reduce((s, b) => s + b.plan.freed, 0);
  const parts = [];
  if (items.length) parts.push(`${items.length} contenu(s)`);
  if (batches.length) parts.push(`des épisodes de ${batches.length} série(s)`);
  $('#dlgCount').textContent = parts.join(' et ');
  $('#dlgSize').textContent = fmtSize(size);
  $('#itemOpts').classList.toggle('hidden', !items.length);
  $('#epInfo').classList.toggle('hidden', !batches.length);
  const codes = (b) => b.plan.rows.map((r) => r.code);
  $('#dlgList').innerHTML = items.map((i) => `<li>${esc(i.title)} <span class="muted">${fmtSize(i.size)} · série/film entier</span></li>`).join('')
    + batches.map((b) => `<li>${esc(b.d.title)} : ${b.plan.rows.length ? esc(codes(b).slice(0, 8).join(', ')) + (codes(b).length > 8 ? ` +${codes(b).length - 8}` : '') : ''}${b.sel.orphans.size ? `${b.plan.rows.length ? ' + ' : ''}${b.sel.orphans.size} torrent(s) orphelin(s)` : ''}
        <span class="muted">libère ${fmtSize(b.plan.freed)}</span></li>`).join('');
  const warn = [];
  const young = items.filter((i) => i.torrents.length && i.seedingDays < 7);
  if (young.length) warn.push(`⚠ ${young.length} contenu(s) seedé(s) depuis moins de 7 jours : vérifie les règles de seed minimum (H&R) de tes trackers privés.`);
  const blocked = batches.reduce((s, b) => s + b.plan.blocked.length, 0);
  if (blocked) warn.push(`⚠ ${blocked} épisode(s) sont dans un pack de saison qui reste en seed : supprimés de la bibliothèque, mais leur place n'est pas libérée tant que le pack existe.`);
  $('#dlgWarn').textContent = warn.join(' ');
  $('#dlgOk').textContent = status.dryRun ? 'Simuler la suppression' : 'Confirmer la suppression';
  $('#confirmDlg').showModal();
});

$('#confirmDlg').addEventListener('close', async () => {
  if ($('#confirmDlg').returnValue !== 'ok') return;
  const keys = [...selected];
  const batches = episodeBatches();
  try {
    const results = [];
    let dryRun = status.dryRun;
    if (keys.length) {
      const r = await post('/api/delete', { keys, torrents: $('#optTorrents').checked, library: $('#optLibrary').checked });
      results.push(...r.results);
      dryRun = r.dryRun;
    }
    if (batches.length) {
      const r = await post('/api/episodes/delete', {
        series: batches.map((b) => ({ key: b.key, fileIds: [...b.sel.files], orphanHashes: [...b.sel.orphans] })),
      });
      results.push(...r.results);
      dryRun = r.dryRun;
    }
    const fails = results.filter((x) => !x.ok).length;
    $('#resTitle').textContent = dryRun ? 'Simulation (rien n\'a été supprimé)' : fails ? `${fails} erreur(s)` : 'Suppression terminée';
    $('#resList').innerHTML = results.map((x) =>
      `<li class="${x.ok ? '' : 'ko'}"><b>${esc(x.title)}</b>${x.freed != null ? ` <span class="muted">· ${fmtSize(x.freed)} libérés</span>` : ''}<br><span class="small">${x.steps.map(esc).join('<br>') || 'rien à faire'}</span></li>`).join('');
    $('#resultDlg').showModal();
    if (!dryRun) {
      const ok = new Set(results.filter((x) => x.ok).map((x) => x.key));
      selected = new Set([...selected].filter((k) => !ok.has(k)));
      for (const k of ok) { epSel.delete(k); details.delete(k); }
    }
    await load(true);
  } catch (e) {
    alert('Erreur : ' + e.message);
  }
});

load();

// ------------------------------------------------------------ Encodage

const PHASE = {
  pending: 'En attente', download: 'Téléchargement', encode: 'Encodage', upload: 'Envoi',
  replace: 'Remplacement', done: 'Terminé', skipped: 'Ignoré', error: 'Erreur',
};
const JOB = { pending: 'En attente', running: 'En cours', done: 'Terminé', error: 'Erreur', cancelled: 'Annulé' };
const ACTIVE_UI = ['download', 'encode', 'upload'];
let qstate = null;
let qTimer = null;

const post = (path, body) => api(path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Requested-By': 'seedbox-manager' },
  body: JSON.stringify(body || {}),
});

const fmtSpeed = (f) => (f.status === 'encode' ? (f.speed ? `${f.speed.toFixed(1)}×` : '') : f.speed ? `${fmtSize(f.speed)}/s` : '');

async function pollQueue() {
  clearTimeout(qTimer);
  try {
    qstate = await api('/api/optimize/status');
    renderQueue();
  } catch { /* serveur indisponible */ }
  const busy = qstate?.jobs.some((j) => j.status === 'running' || j.status === 'pending');
  qTimer = setTimeout(pollQueue, busy ? 1500 : 10000);
}

function renderQueue() {
  const q = qstate;
  $('#queue').classList.toggle('hidden', !q.jobs.length);
  $('#pauseBtn').textContent = q.paused ? 'Reprendre' : 'Pause';
  const notes = [];
  if (!q.ffmpeg) notes.push("ffmpeg introuvable sur ce PC : installe-le (winget install Gyan.FFmpeg) puis relance l'app.");
  if (!q.webdav) notes.push('WebDAV non configuré dans config.json : impossible de récupérer les fichiers.');
  if (q.dryRun) notes.push(`Mode simulation : les fichiers sont encodés mais rien n'est modifié sur la seedbox. Résultats dans ${q.workDir}\\apercu pour vérifier la qualité.`);
  $('#queueNote').innerHTML = notes.map((n) => `<div class="info">${esc(n)}</div>`).join('');

  const saved = q.jobs.reduce((s, j) => s + (j.saved || 0), 0);
  const pending = q.jobs.filter((j) => j.status === 'pending' || j.status === 'running').length;
  $('#queueSummary').textContent = `${pending} en file · ${fmtSize(saved)} gagnés`;

  // Garde ouverts les blocs que l'utilisateur a dépliés
  const open = new Set([...document.querySelectorAll('#jobs details[open]')].map((d) => d.dataset.id));
  $('#jobs').innerHTML = q.jobs.slice().reverse().map((j) => {
    const done = j.files.filter((f) => ['done', 'skipped', 'error'].includes(f.status)).length;
    const cur = j.files.find((f) => ACTIVE_UI.includes(f.status));
    const pct = j.files.length ? ((done + (cur ? cur.progress : 0)) / j.files.length) * 100 : 100;
    const files = j.files.map((f) => `<li class="f-${f.status}">
        <span class="fname" title="${esc(f.remote)}">${esc(f.name)}</span>
        <span class="muted">${PHASE[f.status]}${ACTIVE_UI.includes(f.status) ? ` ${Math.round(f.progress * 100)} % ${fmtSpeed(f)}` : ''}</span>
        <span class="num">${fmtSize(f.size)}${f.newSize != null ? ` → <b class="gain">${fmtSize(f.newSize)}</b>` : ''}</span>
        ${f.message ? `<div class="small muted">${esc(f.message)}</div>` : ''}
      </li>`).join('');
    const actions = ['pending', 'running'].includes(j.status)
      ? `<button class="ghost small-btn" data-cancel="${j.id}">Annuler</button>`
      : `<button class="ghost small-btn" data-remove="${j.id}">Retirer</button>`;
    return `<details class="job j-${j.status}" data-id="${j.id}" ${j.status === 'running' || open.has(j.id) ? 'open' : ''}>
      <summary>
        <span class="jtitle">${esc(j.title)}</span>
        <span class="jstatus">${j.encoding?.label ? `${esc(j.encoding.label)} · ` : ''}${JOB[j.status]} · ${done}/${j.files.length} fichier(s)${j.saved ? ` · −${fmtSize(j.saved)}` : ''}</span>
        ${actions}
        <div class="bar"><div style="width:${pct}%"></div></div>
      </summary>
      ${j.message ? `<div class="small muted jmsg">${esc(j.message)}</div>` : ''}
      <ul class="files">${files}</ul>
    </details>`;
  }).join('');
}

$('#jobs').addEventListener('click', async (e) => {
  const c = e.target.closest('[data-cancel]');
  const r = e.target.closest('[data-remove]');
  if (!c && !r) return;
  e.preventDefault();
  qstate = c ? await post('/api/optimize/cancel', { id: c.dataset.cancel }) : await post('/api/optimize/remove', { id: r.dataset.remove });
  renderQueue();
});
$('#pauseBtn').addEventListener('click', async () => { qstate = await post('/api/optimize/pause', { paused: !qstate.paused }); renderQueue(); });
$('#clearQueueBtn').addEventListener('click', async () => { qstate = await post('/api/optimize/clear'); renderQueue(); });

// ------------------------------------------------------------ Choix du profil d'encodage

const DEFAULT_NET = { down: 10e6, up: 5e6 }; // octets/s si rien n'a encore été mesuré
let chosenPreset = null;

const fmtDuration = (sec) => {
  if (!isFinite(sec) || sec <= 0) return '—';
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  if (h >= 48) return `~${Math.round(h / 24)} jours`;
  return h ? `~${h} h ${String(m).padStart(2, '0')}` : `~${Math.max(1, m)} min`;
};

function estimate(items, p) {
  // Octets et durée en codec "ancien" d'après Jellyfin ; à défaut, la taille entière
  // et une durée déduite d'un débit moyen de 5 Mb/s.
  let bytes = 0, duration = 0, unknown = 0;
  for (const i of items) {
    if (i.optBytes) { bytes += i.optBytes; duration += i.optDuration || i.optBytes / 625e3; }
    else if (!i.codecs.length) { unknown++; bytes += i.size; duration += i.size / 625e3; }
  }
  const down = qstate?.net?.down || DEFAULT_NET.down;
  const up = qstate?.net?.up || DEFAULT_NET.up;
  const out = bytes * p.ratio;
  const time = duration / p.speed + bytes / down + (status.dryRun ? 0 : out / up);
  return { bytes, saving: bytes - out, time, unknown };
}

function renderPresets(items) {
  const presets = qstate?.presets || [];
  if (!chosenPreset || !presets.find((p) => p.id === chosenPreset && p.available)) chosenPreset = qstate?.defaultPreset;
  $('#presetList').innerHTML = presets.map((p) => {
    const e = estimate(items, p);
    const off = !p.available;
    return `<label class="preset ${p.id === chosenPreset ? 'on' : ''} ${off ? 'off' : ''}">
      <input type="radio" name="preset" value="${p.id}" ${p.id === chosenPreset ? 'checked' : ''} ${off ? 'disabled' : ''}>
      <div class="p-head">
        <b>${esc(p.label)}</b>${p.tag ? ` <span class="pill ok">${esc(p.tag)}</span>` : ''}
        <span class="p-est">${off ? '<span class="muted">non disponible sur ce PC</span>'
          : `<b class="gain">−${fmtSize(e.saving)}</b> · ${fmtDuration(e.time)}`}</span>
      </div>
      <div class="p-sum">${esc(p.summary)}</div>
      <div class="p-pc">
        <span>${p.pros.map((x) => `<span class="pro">+ ${esc(x)}</span>`).join('')}</span>
        <span>${p.cons.map((x) => `<span class="con">− ${esc(x)}</span>`).join('')}</span>
      </div>
      <div class="p-meta muted small">${esc(p.encoder)} · ~${Math.round((1 - p.ratio) * 100)} % de gain · ${p.speed.toFixed(1)}× temps réel
        ${p.measured ? `<span class="pill ok">mesuré sur ton PC (${p.measured} fichier${p.measured > 1 ? 's' : ''})</span>` : '(estimation)'}</div>
    </label>`;
  }).join('');
  const cur = presets.find((p) => p.id === chosenPreset);
  const e = cur ? estimate(items, cur) : null;
  const net = qstate?.net || {};
  const speedTxt = (v, d) => (v ? `${fmtSize(v)}/s mesurés` : `~${fmtSize(d)}/s supposés`);
  $('#estNote').textContent = e ? [
    `${fmtSize(e.bytes)} de vidéo à réencoder.`,
    `Durées transfert compris (${speedTxt(net.down, DEFAULT_NET.down)} en téléchargement${status.dryRun ? '' : `, ${speedTxt(net.up, DEFAULT_NET.up)} en envoi`}).`,
    e.unknown ? `${e.unknown} contenu(s) au codec inconnu : estimation approximative.` : '',
    'Les chiffres s\'affinent après chaque fichier encodé.',
  ].filter(Boolean).join(' ') : '';
}

$('#presetList').addEventListener('change', (e) => {
  if (e.target.name !== 'preset') return;
  chosenPreset = e.target.value;
  document.querySelectorAll('.preset').forEach((l) => l.classList.toggle('on', l.querySelector('input').value === chosenPreset));
  renderPresets(data.items.filter((i) => selected.has(i.key)));
});

$('#optimizeBtn').addEventListener('click', async () => {
  const items = data.items.filter((i) => selected.has(i.key));
  try { qstate = await api('/api/optimize/status'); } catch { /* on garde l'ancien */ }
  $('#optCount').textContent = `${items.length} contenu(s)`;
  const already = items.filter((i) => i.codecs.length && !i.optBytes).length;
  $('#optScope').textContent = already ? `${already} contenu(s) déjà en H.265/AV1 seront ignorés.` : '';
  $('#optListTitle').textContent = `Contenus sélectionnés (${items.length})`;
  $('#optList').innerHTML = items.map((i) => `<li>${esc(i.title)} <span class="muted">${esc(i.codecs.join(', ') || 'codec inconnu')} · ${fmtSize(i.size)}</span></li>`).join('');
  renderPresets(items);
  const warn = [];
  const young = items.filter((i) => i.torrents.length && i.seedingDays < 7);
  if (young.length) warn.push(`⚠ ${young.length} contenu(s) seedé(s) depuis moins de 7 jours : retirer le torrent peut te valoir un H&R.`);
  if (qstate && !qstate.ready) warn.push("⚠ L'encodage n'est pas prêt (ffmpeg ou WebDAV manquant) : les tâches attendront.");
  if (status.dryRun) warn.push('Mode Simulation : les fichiers seront encodés en local pour vérification, rien ne sera modifié sur la seedbox.');
  $('#optWarn').textContent = warn.join(' ');
  $('#optDlg').showModal();
});

$('#optDlg').addEventListener('close', async () => {
  if ($('#optDlg').returnValue !== 'ok') return;
  try {
    await post('/api/optimize', { keys: [...selected], presetId: chosenPreset });
    selected.clear();
    render();
    pollQueue();
  } catch (e) {
    alert('Erreur : ' + e.message);
  }
});

// ------------------------------------------------------------ Réglages

const SECTIONS = [
  {
    id: 'transmission', title: 'Transmission', test: true,
    help: "Le client torrent. Sur seedbox.fr : Espace client → Connexions → Remote (Transmission). L'adresse de l'interface web (…/transmission/web/) convient aussi.",
    fields: [
      ['url', 'Adresse', 'https://serveur.seedbox.fr:12345/transmission/'],
      ['username', 'Identifiant'],
      ['password', 'Mot de passe', '', 'secret'],
    ],
  },
  {
    id: 'sonarr', title: 'Sonarr (séries)', test: true,
    help: 'Clé API : dans Sonarr → Settings → General → Security → API Key.',
    fields: [['url', 'Adresse', 'https://serveur.seedbox.fr:12345'], ['apiKey', 'Clé API', '', 'secret']],
  },
  {
    id: 'radarr', title: 'Radarr (films)', test: true,
    help: 'Clé API : dans Radarr → Settings → General → Security → API Key.',
    fields: [['url', 'Adresse', 'https://serveur.seedbox.fr:12345'], ['apiKey', 'Clé API', '', 'secret']],
  },
  {
    id: 'jellyfin', title: 'Jellyfin', test: true,
    help: "Clé API : Tableau de bord → Clés API → « + » (crées-en une dédiée, ex. « Seedbox Manager »). L'utilisateur sert à savoir ce que TU as regardé.",
    fields: [['url', 'Adresse', 'https://serveur.seedbox.fr:12345'], ['apiKey', 'Clé API', '', 'secret'], ['user', 'Utilisateur', "ton nom d'utilisateur Jellyfin"]],
  },
  {
    id: 'webdav', title: "WebDAV (accès aux fichiers, pour l'encodage)", test: true, pathMap: true,
    help: 'Sur seedbox.fr : Espace client → Connexions → WebDAV (souvent https://serveur.seedbox.fr/remote.php/dav/files/identifiant). Facultatif si tu ne fais que supprimer.',
    fields: [['url', 'Adresse', 'https://serveur.seedbox.fr/remote.php/dav/files/identifiant'], ['username', 'Identifiant'], ['password', 'Mot de passe', '', 'secret']],
  },
  {
    id: 'general', title: 'Général',
    fields: [
      ['quotaTB', 'Espace de la seedbox (To)', '3', 'number', 'Utilisé seulement si Transmission ne donne pas la taille du disque.'],
      ['encoding.presetId', "Profil d'encodage par défaut", '', 'preset'],
      ['encoding.minSavingPct', 'Gain minimum pour remplacer un fichier (%)', '20', 'number', "En dessous, l'original est conservé."],
      ['encoding.workDir', 'Dossier de travail local', 'ex. D:/SeedboxWork', 'text', "Fichiers temporaires pendant l'encodage : prévoir ~2,5× la taille du plus gros fichier. Vide = dossier « work » de l'app."],
      ['port', "Port de l'app", '8787', 'number', 'Pris en compte au prochain démarrage.'],
    ],
  },
];

let cfgState = null;

const getPath = (o, path) => path.split('.').reduce((a, k) => a?.[k], o);
const setPath = (o, path, v) => {
  const ks = path.split('.');
  let cur = o;
  ks.slice(0, -1).forEach((k) => { cur = cur[k] ||= {}; });
  cur[ks.at(-1)] = v;
};

function fieldHtml(sec, [key, label, ph = '', type = 'text', hint = '']) {
  const path = sec.id === 'general' ? key : `${sec.id}.${key}`;
  const c = cfgState.config;
  const v = getPath(c, path) ?? '';
  let input;
  if (type === 'secret') {
    const set = c.secretsSet[path];
    input = `<input type="password" data-path="${path}" autocomplete="new-password" placeholder="${set ? '•••••••• déjà renseigné (laisser vide pour garder)' : ''}">`;
  } else if (type === 'preset') {
    input = `<select data-path="${path}">${(qstate?.presets || []).map((p) =>
      `<option value="${p.id}" ${p.id === v ? 'selected' : ''} ${p.available ? '' : 'disabled'}>${esc(p.label)}${p.available ? '' : ' (non disponible)'}</option>`).join('')}</select>`;
  } else {
    input = `<input type="${type === 'number' ? 'number' : 'text'}" data-path="${path}" value="${esc(v)}" placeholder="${esc(ph)}" ${type === 'number' ? 'step="any"' : ''}>`;
  }
  return `<label class="field"><span>${esc(label)}</span>${input}${hint ? `<small class="muted">${esc(hint)}</small>` : ''}</label>`;
}

function pathMapHtml() {
  const rows = cfgState.config.webdav.pathMap;
  return `<div class="pathmap">
    <div class="pm-head"><b>Correspondance des chemins</b>
      <button type="button" class="ghost small-btn" id="detectPaths">Détecter automatiquement</button>
      <button type="button" class="ghost small-btn" id="addPath">+ Ajouter</button></div>
    <small class="muted">Sonarr, Radarr et Transmission voient les fichiers sous un chemin (ex. <code>/downloads/complete/SERIES</code>) que WebDAV expose ailleurs (ex. <code>/Seedbox/SERIES</code>). Indique le préfixe à remplacer, ou laisse la détection automatique le trouver.</small>
    <div id="pmRows">${rows.map((m, i) => `<div class="pm-row">
      <input data-pm="${i}" data-k="from" value="${esc(m.from)}" placeholder="/downloads/complete">
      <span>→</span>
      <input data-pm="${i}" data-k="to" value="${esc(m.to)}" placeholder="/Seedbox">
      <button type="button" class="ghost small-btn" data-pm-del="${i}">✕</button></div>`).join('')}</div>
    <div id="pmResult" class="small"></div>
  </div>`;
}

function renderSettings() {
  $('#settingsBody').innerHTML = SECTIONS.map((sec) => `
    <fieldset class="sec" data-sec="${sec.id}">
      <legend>${esc(sec.title)}</legend>
      ${sec.help ? `<p class="muted small">${esc(sec.help)}</p>` : ''}
      <div class="fields">${sec.fields.map((f) => fieldHtml(sec, f)).join('')}</div>
      ${sec.pathMap ? pathMapHtml() : ''}
      ${sec.test ? `<div class="test-row"><button type="button" class="ghost small-btn" data-test="${sec.id}">Tester</button><span class="test-result small" id="test-${sec.id}"></span></div>` : ''}
    </fieldset>`).join('')
    + (cfgState.mock ? '<p class="info small">Mode démo : les réglages ne sont pas enregistrés sur le disque.</p>' : '')
    + (!cfgState.ffmpeg ? "<p class=\"info small\">ffmpeg n'est pas installé sur ce PC : l'optimisation est désactivée. Voir le README.</p>" : '');
}

// Lit le formulaire (en conservant ce qui n'y figure pas)
function collectSettings() {
  const c = JSON.parse(JSON.stringify(cfgState.config));
  delete c.secretsSet;
  document.querySelectorAll('#settingsBody [data-path]').forEach((el) => {
    let v = el.value;
    if (el.type === 'number') v = v === '' ? '' : Number(v);
    setPath(c, el.dataset.path, v);
  });
  c.webdav.pathMap = [...document.querySelectorAll('#pmRows .pm-row')].map((r) => ({
    from: r.querySelector('[data-k=from]').value.trim(),
    to: r.querySelector('[data-k=to]').value.trim(),
  }));
  return c;
}

// Garde les saisies en cours quand on redessine le formulaire
function keepDraft() {
  cfgState.config = { ...collectSettings(), secretsSet: cfgState.config.secretsSet };
  const typed = {};
  document.querySelectorAll('#settingsBody input[type=password]').forEach((el) => { if (el.value) typed[el.dataset.path] = el.value; });
  return typed;
}
function restoreSecrets(typed) {
  for (const [path, v] of Object.entries(typed)) {
    const el = document.querySelector(`#settingsBody [data-path="${path}"]`);
    if (el) el.value = v;
  }
}

async function openSettings(first = false) {
  try {
    if (!qstate) qstate = await api('/api/optimize/status');
    cfgState = await api('/api/config');
  } catch (e) { alert('Erreur : ' + e.message); return; }
  $('#welcome').classList.toggle('hidden', !first);
  $('#saveMsg').textContent = '';
  renderSettings();
  if (!$('#settingsDlg').open) $('#settingsDlg').showModal();
}

$('#settingsBtn').addEventListener('click', () => openSettings(false));
// Lien direct vers les réglages : http://localhost:8787/#reglages
if (location.hash === '#reglages') setTimeout(() => openSettings(false), 300);

$('#settingsBody').addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.test) {
    const out = $(`#test-${t.dataset.test}`);
    out.className = 'test-result small muted';
    out.textContent = 'Test en cours…';
    try {
      const r = await post('/api/config/test', { service: t.dataset.test, config: collectSettings() });
      out.className = `test-result small ${r.ok ? 'ok-txt' : 'ko-txt'}`;
      out.textContent = (r.ok ? '✓ ' : '✗ ') + r.message;
    } catch (err) { out.className = 'test-result small ko-txt'; out.textContent = '✗ ' + err.message; }
  } else if (t.id === 'addPath' || t.dataset.pmDel !== undefined) {
    const typed = keepDraft();
    if (t.id === 'addPath') cfgState.config.webdav.pathMap.push({ from: '', to: '' });
    else cfgState.config.webdav.pathMap.splice(Number(t.dataset.pmDel), 1);
    renderSettings();
    restoreSecrets(typed);
  } else if (t.id === 'detectPaths') {
    t.disabled = true;
    t.textContent = 'Recherche…';
    try {
      const r = await post('/api/config/detect-paths', { config: collectSettings() });
      if (!r.ok) throw new Error(r.message);
      const typed = keepDraft();
      cfgState.config.webdav.pathMap = r.pathMap;
      renderSettings();
      restoreSecrets(typed);
      $('#pmResult').innerHTML = `<p class="muted">${r.scanned} dossiers WebDAV parcourus${r.pathMap.length ? ' : correspondance remplie ci-dessus, pense à enregistrer.' : '.'}</p><ul>${r.found.map((f) =>
        `<li class="${f.dav ? 'ok-txt' : 'ko-txt'}">${esc(f.path)} → ${f.dav ? esc(f.dav) : 'introuvable dans WebDAV'}</li>`).join('')}</ul>`;
    } catch (err) {
      $('#pmResult').innerHTML = `<p class="ko-txt">✗ ${esc(err.message)}</p>`;
    } finally {
      const b = $('#detectPaths');
      if (b) { b.disabled = false; b.textContent = 'Détecter automatiquement'; }
    }
  }
});

$('#settingsSave').addEventListener('click', async () => {
  const btn = $('#settingsSave');
  btn.disabled = true;
  try {
    const r = await post('/api/config', { config: collectSettings() });
    $('#saveMsg').textContent = r.portChanged ? 'Enregistré. Le nouveau port sera utilisé au prochain démarrage.' : 'Enregistré ✓';
    cfgState.config = r.config;
    qstate = null;
    pollQueue();
    setTimeout(() => { $('#settingsDlg').close(); load(true); }, r.portChanged ? 2500 : 600);
  } catch (e) {
    $('#saveMsg').textContent = '✗ ' + e.message;
  } finally {
    btn.disabled = false;
  }
});

pollQueue();
