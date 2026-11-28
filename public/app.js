const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtSize = (b) => {
  if (!b) return '0';
  const u = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let i = 0;
  // Unités binaires (1 Go = 1024 Mo), comme Windows et l'espace client seedbox.fr
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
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
    if (!streamBusy) setTimeout(refreshStreaming, 0);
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
  const optim = items.filter((i) => !i.optimizeBlock).reduce((s, i) => s + i.estSaving, 0);
  const sug = items.filter((i) => i.suggestDelete);
  $('#stats').innerHTML = `
    <div><b>${items.length}</b><span>contenus</span></div>
    <div class="clickable" data-quick="suggest" title="Afficher les suggestions"><b>${fmtSize(sug.reduce((s, i) => s + i.size, 0))}</b><span>${sug.length} suggestions</span></div>
    <div><b>${fmtSize(never.reduce((s, i) => s + i.size, 0))}</b><span>jamais regardés</span></div>
    <div><b>${fmtSize(optim)}</b><span>gain possible H.265</span></div>`;
  // Liste des trackers pour le filtre
  const cur = $('#fTracker').value;
  $('#fTracker').innerHTML = '<option value="">Tous</option>' + (data.trackers || []).map((t) => `<option value="${esc(t.host)}">${esc(t.host)} (${t.count})</option>`).join('');
  $('#fTracker').value = cur;
  const curP = $('#fProvider').value;
  $('#fProvider').innerHTML = '<option value="">Toutes</option>' + (data.providers || []).map((p) => `<option value="${esc(p.name)}">${esc(shortProvider(p.name))} (${p.count})</option>`).join('');
  $('#fProvider').value = curP;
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

const codecGroup = (c) => (/264|avc/.test(c) ? 'h264' : /hevc|265/.test(c) ? 'hevc' : /av1/.test(c) ? 'av1' : 'other');

function filtered() {
  const q = $('#search').value.trim().toLowerCase();
  const w = $('#fWatch').value;
  const sug = $('#fSuggest').checked, opt = $('#fOptim').checked;
  const minSize = (Number($('#fMinSize').value) || 0) * 2 ** 30;
  const minInactive = Number($('#fInactive').value) || 0;
  const seed = $('#fSeed').value, mon = $('#fMonitored').value, codec = $('#fCodec').value;
  const res = $('#fRes').value, tracker = $('#fTracker').value;
  const dup = $('#fDup').checked, hdr = $('#fHdr').checked, ign = $('#fIgnored').checked;
  const stream = $('#fStream').value, provider = $('#fProvider').value;
  const list = data.items.filter((i) =>
    (!q || i.title.toLowerCase().includes(q) || i.torrents.some((x) => x.name.toLowerCase().includes(q))) &&
    (!typeFilter || i.kind === typeFilter) && (!w || i.watch === w) &&
    (!sug || i.suggestDelete) && (!opt || (i.estSaving > 0 && !i.optimizeBlock)) &&
    i.size >= minSize &&
    (!minInactive || (i.inactiveDays ?? -1) >= minInactive) &&
    (!seed || (seed === 'none' ? !i.torrents.length : i.torrents.length && (seed === 'ok') === i.seedOk)) &&
    (!mon || (i.arr && (mon === 'yes') === (i.arr.monitored !== false))) &&
    (!codec || i.codecs.some((c) => codecGroup(c) === codec)) &&
    (!res || (res === '4k' ? i.maxHeight > 1080 : res === '1080' ? i.maxHeight > 720 && i.maxHeight <= 1080 : i.maxHeight > 0 && i.maxHeight <= 720)) &&
    (!tracker || i.trackers?.includes(tracker)) &&
    (!dup || i.duplicates?.length || i.extraBytes > 0) &&
    (!hdr || i.hdr) &&
    (!stream || (stream === 'mine' ? i.streaming?.mine?.length : stream === 'any' ? i.streaming?.flatrate?.length : i.streaming && !i.streaming.flatrate.length)) &&
    (!provider || i.streaming?.flatrate?.includes(provider)) &&
    (ign ? i.suggest?.ignored : true));
  const val = (i) => {
    switch (sort.key) {
      case 'watch': return WATCH_ORDER[i.watch];
      case 'title': return i.title.toLowerCase();
      case 'score': return i.suggest?.ignored ? -1 : (i.suggest?.blocked ? 0.5 : 0) + (i.suggest?.score || 0) * (i.suggestDelete ? 10 : 1);
      // Jamais regardé = le plus ancien possible
      case 'lastPlayed': return i.lastPlayed ? Date.parse(i.lastPlayed) : 0;
      default: return i[sort.key] ?? -1;
    }
  };
  return list.sort((a, b) => (val(a) > val(b) ? 1 : val(a) < val(b) ? -1 : 0) * sort.dir);
}

function renderTabs() {
  document.querySelectorAll('#typeTabs button[data-type]').forEach((b) => {
    const t = b.dataset.type;
    const list = data.items.filter((i) => !t || i.kind === t);
    b.classList.toggle('on', t === typeFilter && $('#filesView').classList.contains('hidden'));
    b.querySelector('.n').textContent = `${list.length} · ${fmtSize(list.reduce((s, i) => s + i.size, 0))}`;
  });
}

function render() {
  const list = filtered();
  document.querySelectorAll('th[data-sort]').forEach((th) => {
    th.classList.toggle('sorted', th.dataset.sort === sort.key);
    th.dataset.dir = sort.dir > 0 ? '▲' : '▼';
  });

  const grid = viewMode === 'grid';
  $('#listView .table-wrap').classList.toggle('hidden', grid);
  $('#grid').classList.toggle('hidden', !grid);
  if (grid) {
    $('#grid').innerHTML = list.length ? list.map(card).join('') : '<div class="empty">Aucun contenu ne correspond aux filtres.</div>';
    $('#rows').innerHTML = '';
  } else {
    $('#grid').innerHTML = '';
    $('#rows').innerHTML = list.length ? list.map((i) => row(i) + (expanded.has(i.key) ? detailRow(i) : '')).join('') :
      '<tr><td colspan="8" class="empty">Aucun contenu ne correspond aux filtres.</td></tr>';
  }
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
    ? `${i.ratio.toFixed(2)} · ${i.seedingDays} j${i.torrents.length > 1 ? ` <span class="muted">(${i.torrents.length} torrents)</span>` : ''}
       <div class="small ${i.seedOk ? 'ok-txt' : 'warn-txt'}">${i.seedOk ? 'seed OK' : `seed : encore ${i.seedRemaining} j`}${i.inactiveDays >= 7 ? ` · <span class="muted">inactif ${i.inactiveDays} j</span>` : ''}</div>
       ${i.up7d != null && i.upDays >= 1 ? `<div class="small ${i.earning ? 'up-txt' : 'muted'}" title="Envoyé sur ${i.upDays >= 7 ? '7 jours' : `${i.upDays} j (historique en cours de constitution)`}">↑ ${fmtSize(i.up7d)} / ${i.upDays >= 7 ? '7' : Math.floor(i.upDays)} j</div>` : ''}`
    : '<span class="muted">pas de torrent</span>';
  const codec = i.codecs.length ? i.codecs.join(', ') + (i.maxHeight ? ` · ${i.maxHeight}p` : '') : '—';
  const sub = i.kind === 'torrent'
    ? `<div class="sub">${esc(i.torrents[0].dir)}</div>`
    : i.torrents.length ? `<div class="sub" title="${esc(i.torrents.map((t) => t.name).join('\n'))}">${esc(i.torrents[0].name)}${i.torrents.length > 1 ? ' …' : ''}</div>` : '';
  const canExpand = i.kind === 'series' && i.arr?.app === 'sonarr';
  const nSel = selCount(epSel.get(i.key));
  return `<tr class="${selected.has(i.key) ? 'sel' : ''} ${expanded.has(i.key) ? 'expanded' : ''}" data-key="${esc(i.key)}">
    <td class="c-check"><input type="checkbox" ${selected.has(i.key) ? 'checked' : ''}></td>
    <td class="title"><div class="tcell">${posterImg(posterUrl(i), 'thumb')}<div class="tmain">
      ${canExpand ? `<button type="button" class="exp ${expanded.has(i.key) ? 'open' : ''}" data-exp="${esc(i.key)}" title="Voir les saisons et épisodes">▸</button>` : '<span class="exp-space"></span>'}
      <span class="kind k-${i.kind}">${KIND[i.kind]}</span>
      ${esc(i.title)}${i.year ? ` <span class="muted">(${i.year})</span>` : ''}
      ${i.arr && i.arr.monitored === false ? '<span class="tag-muted" title="Sonarr/Radarr ne cherchent plus de nouveaux fichiers">non suivi</span>' : ''}
      ${i.hdr ? `<span class="tag-muted">${i.hdr === 'DV' ? 'Dolby Vision' : 'HDR'}</span>` : ''}
      ${nSel && !selected.has(i.key) ? `<span class="pill ep-pill">${nSel} élément(s) cochés</span>` : ''}
      ${sub}
      ${streamChips(i.streaming)}
    </div></div></td>
    <td class="num"><b>${fmtSize(i.size)}</b>${i.extraBytes ? `<div class="small warn-txt" title="Torrent d'une autre version, en plus du fichier de la bibliothèque">dont ${fmtSize(i.extraBytes)} en double</div>` : ''}${i.perEpisode ? `<div class="small muted">${fmtSize(i.perEpisode)}/ép.</div>` : ''}</td>
    <td>${suggestBadge(i)}</td>
    <td><span class="wbadge ${wc}">${wl}</span> <span class="muted small">${esc(watchDetail)} ${esc(last)}</span></td>
    <td class="num">${fmtAge(i.ageDays)}</td>
    <td class="num">${tor}</td>
    <td class="num">${esc(codec)}${i.estSaving ? (i.optimizeBlock
      ? `<div class="small warn-txt" title="${esc(`${i.optimizeBlock.label} : ${i.optimizeBlock.detail}`)}">🔒 −${fmtSize(i.estSaving)}</div>`
      : `<div class="gain">−${fmtSize(i.estSaving)}</div>`) : ''}</td>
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
  const dup = e.torrents.length > 1 ? ` <span class="pill" title="${esc(e.torrents.map((h) => d.torrents[h]?.name).join('\n'))}">${e.torrents.length} torrents</span>` : '';
  return `<span title="${esc(t.name)}">${kind}</span> <span class="muted">· ${t.ratio.toFixed(2)}</span>${dup}`;
}

function detailRow(i) {
  const d = details.get(i.key);
  let content;
  if (!d || d.loading) content = '<div class="ep-panel muted">Chargement des épisodes…</div>';
  else if (d.error) content = `<div class="ep-panel"><div class="error">${esc(d.error)}</div></div>`;
  else content = episodePanel(i, d);
  return `<tr class="detail" data-detail="${esc(i.key)}"><td colspan="8">${content}</td></tr>`;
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
  const arrSel = items.filter((i) => i.arr);
  const allUnmonitored = arrSel.length && arrSel.every((i) => i.arr.monitored === false);
  $('#monitorBtn').classList.toggle('hidden', !arrSel.length);
  $('#monitorBtn').textContent = allUnmonitored ? 'Reprendre le suivi' : 'Ne plus suivre';
  $('#monitorBtn').dataset.monitor = allUnmonitored ? '1' : '0';
  $('#optimizeBtn').disabled = !items.length;
  $('#optimizeBtn').classList.remove('hidden');
  $('#optimizeBtn').title = items.length ? '' : "L'optimisation se fait par série ou film entier : coche la ligne de la série";
}

// ------------------------------------------------------------ Interactions

$('#rows').addEventListener('click', (e) => {
  const why = e.target.closest('[data-why]');
  if (why) { openWhy(why.dataset.why); return; }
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
  const withExtra = items.filter((i) => i.extraBytes > 0);
  $('#onlyUnlinkedWrap').classList.toggle('hidden', !withExtra.length);
  $('#optOnlyUnlinked').checked = false;
  $('#epInfo').classList.toggle('hidden', !batches.length);
  const codes = (b) => b.plan.rows.map((r) => r.code);
  $('#dlgList').innerHTML = items.map((i) => `<li>${esc(i.title)} <span class="muted">${fmtSize(i.size)} · ${i.kind === 'series' ? 'série entière' : i.kind === 'movie' ? 'film' : 'torrent'}</span>${i.suggest?.reasons?.[0] ? `<br><span class="small muted">↳ ${esc(i.suggest.reasons[0].label)}</span>` : ''}</li>`).join('')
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
      const r = await post('/api/delete', { keys, torrents: $('#optTorrents').checked, library: $('#optLibrary').checked, onlyUnlinked: $('#optOnlyUnlinked').checked });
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
  if (q.waitingSchedule) notes.push(`En attente de la plage horaire : l'encodage reprendra à ${q.schedule.start} (jusqu'à ${q.schedule.end}).`);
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

// Contenus protégés que l'utilisateur a choisi de forcer
const forcedKeys = () => new Set([...document.querySelectorAll('#protectList input[data-force]:checked')].map((x) => x.dataset.force));

function estimate(allItems, p) {
  const forced = forcedKeys();
  const items = allItems.filter((i) => !i.optimizeBlock || forced.has(i.key));
  // Octets et durée en codec "ancien" d'après Jellyfin ; à défaut, la taille entière
  // et une durée déduite d'un débit moyen de 5 Mb/s.
  let bytes = 0, duration = 0, unknown = 0, uhd = 0, uhdDur = 0;
  const downscale = $('#optDownscale').checked;
  const withHdr = $('#optHdr').checked;
  for (const i of items) {
    // Dolby Vision jamais réencodé ; HDR10 seulement si l'option est cochée
    if (i.hdr === 'DV' || (i.hdr && !withHdr)) continue;
    if (i.optBytes) { bytes += i.optBytes; duration += i.optDuration || i.optBytes / 625e3; }
    else if (!i.codecs.length) { unknown++; bytes += i.size; duration += i.size / 625e3; }
    // 4K déjà en H.265 : réencodée seulement avec l'option 4K → 1080p
    if (downscale && i.uhdBytes) {
      const already = Math.min(i.uhdBytes, i.optBytes);
      uhd += i.uhdBytes - already; uhdDur += i.uhdDuration * (1 - already / i.uhdBytes);
    }
  }
  const down = qstate?.net?.down || DEFAULT_NET.down;
  const up = qstate?.net?.up || DEFAULT_NET.up;
  // Une 4K réduite en 1080p tombe à ~15-25 % de sa taille, mais se décode ~2× plus lentement
  const out = bytes * p.ratio * (downscale ? 0.6 : 1) + uhd * p.ratio * 0.4;
  bytes += uhd;
  duration += uhdDur * 2;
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

// Les options 4K / HDR changent les estimations
function updateForceState() {
  const items = data.items.filter((i) => selected.has(i.key));
  const forced = forcedKeys();
  const boxes = [...document.querySelectorAll('#protectList input[data-force]')];
  $('#optForce').checked = boxes.length > 0 && boxes.every((b) => b.checked);
  $('#optForce').indeterminate = forced.size > 0 && forced.size < boxes.length;
  $('#optOk').disabled = items.every((i) => i.optimizeBlock && !forced.has(i.key));
  document.querySelectorAll('#protectList li').forEach((li) => li.classList.toggle('forced', li.querySelector('input').checked));
  renderPresets(items);
}
['#optDownscale', '#optHdr'].forEach((s) => $(s).addEventListener('change', () => renderPresets(data.items.filter((i) => selected.has(i.key)))));
$('#optForce').addEventListener('change', () => {
  document.querySelectorAll('#protectList input[data-force]').forEach((b) => { b.checked = $('#optForce').checked; });
  updateForceState();
});
$('#protectList').addEventListener('change', updateForceState);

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
  const blocked = items.filter((i) => i.optimizeBlock);
  $('#protectBox').classList.toggle('hidden', !blocked.length);
  $('#optForce').checked = false;
  $('#optForce').indeterminate = false;
  $('#protectCount').textContent = `${blocked.length} contenu(s)`;
  $('#protectList').innerHTML = blocked.map((i) => `<li><label class="check">
      <input type="checkbox" data-force="${esc(i.key)}">
      <span><b>${esc(i.title)}</b> <span class="muted">· ${esc(i.optimizeBlock.label)}${i.optimizeBlock.detail ? ` (${esc(i.optimizeBlock.detail)})` : ''}</span>
      ${i.optimizeBlock.code === 'seed' ? '<span class="pill">risque H&R</span>' : ''}</span></label></li>`).join('');
  $('#optOk').disabled = blocked.length === items.length;
  const uhd = items.reduce((s, i) => s + (i.uhdBytes || 0), 0);
  $('#uhdInfo').textContent = uhd ? `(${fmtSize(uhd)} de 4K dans la sélection)` : '(pas de 4K dans la sélection)';
  const sch = qstate?.schedule;
  $('#scheduleNote').classList.toggle('hidden', !sch?.enabled);
  if (sch?.enabled) $('#scheduleNote').textContent = `Plage horaire active : l'encodage ne tourne qu'entre ${sch.start} et ${sch.end} (modifiable dans les Réglages).`;
  renderPresets(items);
  const warn = [];
  const young = items.filter((i) => i.torrents.length && i.seedingDays < 7);
  if (young.length) warn.push(`⚠ ${young.length} contenu(s) seedé(s) depuis moins de 7 jours : retirer le torrent peut te valoir un H&R.`);
  if (qstate && !qstate.ready) warn.push("⚠ L'encodage n'est pas prêt (ffmpeg ou WebDAV manquant) : les tâches attendront.");
  const hdrItems = items.filter((i) => i.hdr);
  if (hdrItems.length) warn.push(`${hdrItems.length} contenu(s) HDR/Dolby Vision : ignorés sauf si tu coches « Inclure les fichiers HDR10 » (le Dolby Vision n'est jamais réencodé).`);
  if (status.dryRun) warn.push('Mode Simulation : les fichiers seront encodés en local pour vérification, rien ne sera modifié sur la seedbox.');
  $('#optWarn').textContent = warn.join(' ');
  $('#optDlg').showModal();
});

$('#optDlg').addEventListener('close', async () => {
  if ($('#optDlg').returnValue !== 'ok') return;
  try {
    const r = await post('/api/optimize', { keys: [...selected], presetId: chosenPreset, downscale: $('#optDownscale').checked, includeHdr: $('#optHdr').checked, forceKeys: [...forcedKeys()] });
    if (r.skipped?.length) {
      $('#resTitle').textContent = `${r.added} contenu(s) ajouté(s) à la file, ${r.skipped.length} protégé(s)`;
      $('#resList').innerHTML = r.skipped.map((x) => `<li><b>${esc(x.title)}</b><br><span class="small">🔒 non optimisé : ${esc(x.reason)}</span></li>`).join('');
      $('#resultDlg').showModal();
    }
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
    id: 'streaming', title: 'Streaming (Netflix, Disney+…)', test: true, streamingMine: true,
    help: "Pour savoir si un contenu est disponible sur une plateforme. Clé API gratuite : crée un compte sur themoviedb.org → Paramètres → API → « Jeton d'accès en lecture » (ou clé API). Les titres de tes contenus sont envoyés à TMDB pour la recherche.",
    fields: [
      ['tmdbKey', 'Clé API ou jeton TMDB', '', 'secret'],
      ['country', 'Pays', 'FR', 'text', 'Code pays à 2 lettres (FR, BE, CH, CA…)'],
      ['mine', 'Mes abonnements', 'ex. Netflix, Disney Plus', 'list', "Un contenu dispo sur l'un d'eux est davantage suggéré"],
    ],
  },
  {
    id: 'suggest', title: 'Suggestions de suppression',
    help: "Rien n'est jamais supprimé automatiquement : ces seuils servent seulement à te proposer des contenus, avec leurs raisons. Chaque raison ajoute des points ; un contenu est suggéré à partir du score minimum.",
    fields: [
      ['suggest.unwatchedDays', 'Jamais regardé depuis (jours)', '30', 'number', '2 points'],
      ['suggest.watchedDays', 'Regardé en entier il y a (jours)', '60', 'number', '2 points'],
      ['suggest.abandonedDays', 'Commencé puis abandonné depuis (jours)', '90', 'number', '1 point'],
      ['suggest.inactiveDays', 'Torrent inactif depuis (jours)', '30', 'number', '1 point : il ne rapporte plus de ratio'],
      ['suggest.bigGB', 'Gros volume à partir de (Go)', '40', 'number', '1 point'],
      ['suggest.protectUpGB', 'Rapporte encore du ratio à partir de (Go envoyés sur 7 j)', '1', 'number', "Au-dessus, le contenu n'est ni suggéré à cause de son inactivité, ni optimisé (l'optimisation retire le torrent)"],
      ['suggest.minScore', 'Score minimum pour suggérer', '2', 'number', 'Plus haut = moins de suggestions'],
    ],
  },
  {
    id: 'seed', title: 'Seed minimum par tracker', seedRules: true,
    help: "Durée de seed (ou ratio) exigée par tes trackers avant de pouvoir supprimer sans risque de Hit & Run. Un contenu dont le seed n'est pas terminé n'est jamais suggéré.",
    fields: [],
  },
  {
    id: 'schedule', title: "Plage horaire d'encodage",
    help: "Pour n'encoder que la nuit par exemple. En dehors de la plage, la file attend (le fichier en cours se termine).",
    fields: [
      ['encoding.schedule.enabled', 'Activer la plage horaire', '', 'checkbox'],
      ['encoding.schedule.start', 'Début', '01:00', 'time'],
      ['encoding.schedule.end', 'Fin', '08:00', 'time'],
    ],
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
  const path = ['general', 'suggest', 'schedule'].includes(sec.id) ? key : `${sec.id}.${key}`;
  const c = cfgState.config;
  const v = getPath(c, path) ?? '';
  let input;
  if (type === 'list') {
    return `<label class="field"><span>${esc(label)}</span><input type="text" data-path="${path}" data-list="1" value="${esc((v || []).join(', '))}" placeholder="${esc(ph)}">${hint ? `<small class="muted">${esc(hint)}</small>` : ''}</label>`;
  }
  if (type === 'checkbox') {
    return `<label class="field field-check"><input type="checkbox" data-path="${path}" ${v ? 'checked' : ''}> <span>${esc(label)}</span></label>`;
  }
  if (type === 'time') {
    return `<label class="field"><span>${esc(label)}</span><input type="time" data-path="${path}" value="${esc(v)}"></label>`;
  }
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

function seedRulesHtml() {
  const rules = cfgState.config.seedRules || [];
  const known = new Set(rules.map((r) => r.tracker));
  const detected = (data?.trackers || []).filter((t) => !known.has(t.host));
  return `<div class="pathmap">
    <div id="srRows">${rules.map((r, i) => `<div class="sr-row">
      <input data-k="tracker" value="${esc(r.tracker)}" placeholder="(règle par défaut : tous les trackers)" ${!r.tracker ? 'title="Règle par défaut"' : ''}>
      <label>seed <input type="number" data-k="minDays" value="${r.minDays}" min="0"> j</label>
      <label>ou ratio <input type="number" data-k="minRatio" value="${r.minRatio}" min="0" step="0.1"></label>
      ${r.tracker ? `<button type="button" class="ghost small-btn" data-sr-del="${i}">✕</button>` : '<span class="muted small">par défaut</span>'}
    </div>`).join('')}</div>
    <div class="pm-head"><button type="button" class="ghost small-btn" id="addRule">+ Ajouter une règle</button>
      ${detected.length ? `<span class="muted small">Trackers détectés : ${detected.map((t) => `<button type="button" class="ghost small-btn" data-sr-add="${esc(t.host)}">+ ${esc(t.host)}</button>`).join(' ')}</span>` : ''}</div>
    <small class="muted">Le seed est terminé quand la durée OU le ratio est atteint. Le nom du tracker peut être partiel (ex. « c411 »).</small>
  </div>`;
}

function renderSettings() {
  $('#settingsBody').innerHTML = SECTIONS.map((sec) => `
    <fieldset class="sec" data-sec="${sec.id}">
      <legend>${esc(sec.title)}</legend>
      ${sec.help ? `<p class="muted small">${esc(sec.help)}</p>` : ''}
      <div class="fields">${sec.fields.map((f) => fieldHtml(sec, f)).join('')}</div>
      ${sec.pathMap ? pathMapHtml() : ''}
      ${sec.seedRules ? seedRulesHtml() : ''}
      ${sec.streamingMine ? mineChipsHtml() : ''}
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
    if (el.type === 'checkbox') v = el.checked;
    if (el.dataset.list) v = v.split(',').map((x) => x.trim()).filter(Boolean);
    setPath(c, el.dataset.path, v);
  });
  c.seedRules = [...document.querySelectorAll('#srRows .sr-row')].map((r) => ({
    tracker: r.querySelector('[data-k=tracker]').value.trim(),
    minDays: Number(r.querySelector('[data-k=minDays]').value) || 0,
    minRatio: Number(r.querySelector('[data-k=minRatio]').value) || 0,
  }));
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
  } else if (t.dataset.mineAdd !== undefined) {
    const input = document.querySelector('[data-path="streaming.mine"]');
    const list = input.value.split(',').map((x) => x.trim()).filter(Boolean);
    if (!list.includes(t.dataset.mineAdd)) list.push(t.dataset.mineAdd);
    input.value = list.join(', ');
    t.remove();
  } else if (t.id === 'addRule' || t.dataset.srDel !== undefined || t.dataset.srAdd !== undefined) {
    const typed = keepDraft();
    if (t.id === 'addRule') cfgState.config.seedRules.push({ tracker: '', minDays: 7, minRatio: 1 });
    else if (t.dataset.srAdd !== undefined) cfgState.config.seedRules.push({ tracker: t.dataset.srAdd, minDays: 7, minRatio: 1 });
    else cfgState.config.seedRules.splice(Number(t.dataset.srDel), 1);
    renderSettings();
    restoreSecrets(typed);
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

// Espace disque mis à jour en direct, sans recharger toute la liste
setInterval(async () => {
  if (!data?.space || document.hidden) return;
  try {
    const s = await api('/api/space');
    if (s?.free != null) { data.space = s; updateSelection(); }
  } catch { /* serveur indisponible */ }
}, 60_000);

// ------------------------------------------------------------ Suggestions : badge et fenêtre « Pourquoi ? »

function suggestBadge(i) {
  const s = i.suggest;
  if (!s) return '';
  const n = s.reasons.filter((r) => r.weight > 0).length;
  if (s.ignored) return `<button type="button" class="sbadge s-ignored" data-why="${esc(i.key)}">ignoré</button>`;
  if (i.suggestDelete) return `<button type="button" class="sbadge s-delete" data-why="${esc(i.key)}" title="${esc(s.reasons.map((r) => r.label).join('\n'))}">À supprimer ? · ${n} raison${n > 1 ? 's' : ''}</button>`;
  if (s.blocked && s.score >= 2) return `<button type="button" class="sbadge s-wait" data-why="${esc(i.key)}" title="${esc(s.keep.map((k) => k.label).join('\n'))}">Plus tard · seed ${i.seedRemaining} j</button>`;
  if (s.keep.length && !n) return `<button type="button" class="sbadge s-keep" data-why="${esc(i.key)}">À garder</button>`;
  return `<button type="button" class="sbadge s-none" data-why="${esc(i.key)}">${n ? `${n} indice${n > 1 ? 's' : ''}` : 'Pourquoi ?'}</button>`;
}

let whyKey = null;

function openWhy(key) {
  const i = data.items.find((x) => x.key === key);
  if (!i) return;
  whyKey = key;
  const s = i.suggest;
  $('#whyTitle').textContent = i.title;
  $('#whySub').textContent = `${KIND[i.kind]} · ${fmtSize(i.size)} · ${WATCH[i.watch][0]}${i.lastPlayed ? ` (vu le ${fmtDate(i.lastPlayed)})` : ''} · ajouté il y a ${fmtAge(i.ageDays)}`;
  const verdict = s.ignored
    ? '<div class="verdict v-ignored">Tu as choisi de ne plus voir ce contenu dans les suggestions.</div>'
    : i.suggestDelete
      ? `<div class="verdict v-delete">Suggéré à la suppression (score ${s.score}, seuil ${cfgMinScore()}).</div>`
      : s.blocked
        ? '<div class="verdict v-wait">Pas maintenant : le seed minimum n\'est pas atteint.</div>'
        : `<div class="verdict v-none">Pas suggéré (score ${s.score}, seuil ${cfgMinScore()}).</div>`;
  const reasons = s.reasons.length
    ? `<h3>Raisons de supprimer</h3><ul class="why-list">${s.reasons.map((r) => `<li><span class="dots">${'●'.repeat(r.weight) || '○'}</span><div><b>${esc(r.label)}</b>${r.detail ? `<div class="muted small">${esc(r.detail)}</div>` : ''}</div></li>`).join('')}</ul>`
    : '<p class="muted">Aucune raison particulière de supprimer ce contenu.</p>';
  const keep = s.keep.length
    ? `<h3>Raisons de garder</h3><ul class="why-list keep">${s.keep.map((k) => `<li><span class="dots">${k.blocking ? '⛔' : '✓'}</span><div><b>${esc(k.label)}</b>${k.detail ? `<div class="muted small">${esc(k.detail)}</div>` : ''}</div></li>`).join('')}</ul>`
    : '';
  const torrents = i.torrents.length
    ? `<h3>Torrents</h3><table class="eps"><tbody>${i.torrents.map((t) => `<tr>
        <td class="eptitle" title="${esc(t.name)}">${esc(t.name)}${t.unlinked ? ' <span class="pill">autre version</span>' : ''}</td>
        <td class="num">${fmtSize(t.size)}</td>
        <td class="small">ratio ${t.ratio.toFixed(2)} · ${t.seedingDays} j de seed</td>
        <td class="small ${t.seed?.ok ? 'ok-txt' : 'warn-txt'}">${t.seed?.ok ? 'seed OK' : `encore ${t.seed?.remainingDays} j`} <span class="muted">(${esc(t.seed?.rule || '')})</span></td>
        <td class="small muted">${t.up7d != null && t.upDays >= 1 ? `↑ ${fmtSize(t.up7d)} / ${t.upDays >= 7 ? '7' : Math.floor(t.upDays)} j · ` : ''}${t.inactiveDays != null ? `actif il y a ${t.inactiveDays} j` : ''}</td>
      </tr>`).join('')}</tbody></table>`
    : '';
  const st = i.streaming;
  const stream = !status.streaming ? ''
    : !st ? '<h3>Streaming</h3><p class="muted small">Recherche en cours…</p>'
      : st.notFound ? '<h3>Streaming</h3><p class="muted small">Titre introuvable sur TMDB.</p>'
        : `<h3>Streaming (${esc(status.country || 'FR')})</h3>${st.flatrate.length || st.free.length
          ? `<p>${streamChips(st, true)}</p>`
          : '<p class="muted small">Disponible sur aucune plateforme d\'abonnement.</p>'}${st.link ? `<p class="small"><a href="${esc(st.link)}" target="_blank" rel="noopener noreferrer">Voir les offres sur TMDB / JustWatch ↗</a></p>` : ''}`;
  $('#whyBody').innerHTML = verdict + reasons + keep + stream + torrents;
  $('#whyIgnore').textContent = s.ignored ? 'Suggérer de nouveau' : 'Ne plus me le suggérer';
  $('#whyOptimize').classList.toggle('hidden', !(i.optimizeBlock && i.estSaving > 0));
  $('#whySelect').textContent = selected.has(key) ? 'Retirer de la sélection' : 'Ajouter à la sélection';
  $('#whyDlg').showModal();
}

const cfgMinScore = () => status?.minScore ?? 2;

$('#whyIgnore').addEventListener('click', async () => {
  const i = data.items.find((x) => x.key === whyKey);
  await post('/api/suggest/ignore', { keys: [whyKey], ignore: !i.suggest.ignored });
  $('#whyDlg').close();
  await load(true);
});

// Optimiser un contenu protégé : ouvre la fenêtre d'optimisation avec ce contenu coché « forcer »
$('#whyOptimize').addEventListener('click', async () => {
  const key = whyKey;
  $('#whyDlg').close();
  selected.add(key);
  render();
  $('#optimizeBtn').click();
  for (let n = 0; n < 20 && !$('#optDlg').open; n++) await new Promise((r) => setTimeout(r, 50));
  const box = document.querySelector(`#protectList input[data-force="${CSS.escape(key)}"]`);
  if (box) { box.checked = true; updateForceState(); }
});

$('#whySelect').addEventListener('click', () => {
  selected.has(whyKey) ? selected.delete(whyKey) : selected.add(whyKey);
  $('#whyDlg').close();
  render();
});

// ------------------------------------------------------------ Filtres avancés et tri

$('#advBtn').addEventListener('click', () => {
  $('#advPanel').classList.toggle('hidden');
  $('#advBtn').textContent = $('#advPanel').classList.contains('hidden') ? 'Filtres avancés ▾' : 'Filtres avancés ▴';
});
['#fMinSize', '#fInactive', '#fSeed', '#fMonitored', '#fCodec', '#fRes', '#fTracker', '#fDup', '#fHdr', '#fIgnored', '#fStream', '#fProvider']
  .forEach((s) => $(s).addEventListener('input', render));
$('#advReset').addEventListener('click', () => {
  ['#fMinSize', '#fInactive'].forEach((s) => { $(s).value = ''; });
  ['#fSeed', '#fMonitored', '#fCodec', '#fRes', '#fTracker', '#fStream', '#fProvider'].forEach((s) => { $(s).value = ''; });
  ['#fDup', '#fHdr', '#fIgnored'].forEach((s) => { $(s).checked = false; });
  render();
});

$('#sortSel').addEventListener('input', () => {
  const k = $('#sortSel').value;
  sort = { key: k, dir: ['title', 'lastPlayed'].includes(k) ? 1 : -1 };
  render();
});

// Clic sur « N suggestions » dans l'en-tête : filtre + tri par score
$('#stats').addEventListener('click', (e) => {
  if (!e.target.closest('[data-quick="suggest"]')) return;
  showFiles(false);
  $('#fSuggest').checked = true;
  $('#sortSel').value = 'score';
  sort = { key: 'score', dir: -1 };
  render();
});

// ------------------------------------------------------------ Ne plus suivre

$('#monitorBtn').addEventListener('click', async () => {
  const items = data.items.filter((i) => selected.has(i.key) && i.arr);
  const monitored = $('#monitorBtn').dataset.monitor === '1';
  const what = monitored
    ? `Reprendre le suivi de ${items.length} contenu(s) dans Sonarr/Radarr ?`
    : `Ne plus suivre ${items.length} contenu(s) ?\n\nSonarr ne téléchargera plus les nouveaux épisodes de ces séries et Radarr ne cherchera plus ces films. Rien n'est supprimé.`;
  if (!confirm(what)) return;
  try {
    const r = await post('/api/monitor', { keys: items.map((i) => i.key), monitored });
    $('#resTitle').textContent = r.dryRun ? 'Simulation (rien n\'a été modifié)' : 'Suivi mis à jour';
    $('#resList').innerHTML = r.results.map((x) => `<li class="${x.ok ? '' : 'ko'}"><b>${esc(x.title)}</b><br><span class="small">${x.steps.map(esc).join('<br>')}</span></li>`).join('');
    $('#resultDlg').showModal();
    await load(true);
  } catch (e) { alert('Erreur : ' + e.message); }
});

// ------------------------------------------------------------ Fichiers hors gestion (WebDAV)

const files = { mode: 'unmanaged', path: '/', data: null, sel: new Map(), loading: false, total: null };
const STATUS = {
  unmanaged: ['non géré', 's-delete'],
  managed: ['géré', 's-keep'],
  mixed: ['dossier mixte', 's-none'],
};

function showFiles(on) {
  $('#listView').classList.toggle('hidden', on);
  $('#filesView').classList.toggle('hidden', !on);
  document.querySelector('#typeTabs [data-view="files"]').classList.toggle('on', on);
  if (on) document.querySelectorAll('#typeTabs [data-type]').forEach((b) => b.classList.remove('on'));
  else renderTabs();
}

$('#typeTabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.view === 'files') {
    showFiles(true);
    $('#actionBar').classList.add('hidden');
    if (!files.data) loadFiles();
    else renderFiles();
  } else if (b.dataset.type !== undefined) {
    showFiles(false);
    updateSelection();
  }
});

document.querySelectorAll('[data-fmode]').forEach((b) => b.addEventListener('click', () => {
  files.mode = b.dataset.fmode;
  document.querySelectorAll('[data-fmode]').forEach((x) => x.classList.toggle('on', x === b));
  files.sel.clear();
  loadFiles();
}));
$('#filesRefresh').addEventListener('click', () => loadFiles());

async function loadFiles(path = files.path) {
  files.loading = true;
  files.path = path;
  $('#filesRows').innerHTML = '<tr><td colspan="6" class="empty">Lecture de la seedbox…</td></tr>';
  try {
    files.data = files.mode === 'unmanaged'
      ? await api('/api/files/unmanaged')
      : await api('/api/files?path=' + encodeURIComponent(path));
    if (files.mode === 'unmanaged') files.total = files.data.total;
  } catch (e) {
    files.data = null;
    $('#filesRows').innerHTML = `<tr><td colspan="6" class="empty">${esc(e.message)}</td></tr>`;
  }
  files.loading = false;
  renderFiles();
}

function renderFiles() {
  const d = files.data;
  const tab = document.querySelector('#typeTabs [data-view="files"] .n');
  if (files.total != null) tab.textContent = fmtSize(files.total);
  if (!d) return;
  const browse = files.mode === 'browse';
  // Fil d'Ariane
  if (browse) {
    const parts = d.path.split('/').filter(Boolean);
    $('#filesCrumb').innerHTML = `<a href="#" data-go="/">racine</a>` + parts.map((p, i) => ` / <a href="#" data-go="/${parts.slice(0, i + 1).map(esc).join('/')}">${esc(p)}</a>`).join('');
  } else $('#filesCrumb').innerHTML = '';
  $('#filesNote').innerHTML = browse
    ? 'Tailles fournies par le serveur WebDAV. Avec les hardlinks, un même fichier est compté dans chaque dossier où il apparaît (ex. FILMS et radarr) : la somme des dossiers dépasse donc l\'espace réellement occupé.'
    : `<b>${d.entries.length} éléments · ${fmtSize(d.total)}</b> présents sur la seedbox mais inconnus de Transmission, Sonarr et Radarr (ajouts manuels, imports ratés, restes de torrents supprimés…). Ils ne seedent pas et ne sont pas suivis.${d.partial ? ' <i>Analyse partielle (trop de dossiers).</i>' : ''} Seuls ces éléments peuvent être supprimés ici.`;
  $('#filesRows').innerHTML = d.entries.length ? d.entries.map((e) => {
    const [sl, sc] = STATUS[e.status];
    const on = files.sel.has(e.path);
    const jf = e.jellyfin;
    const jfTxt = (jf ? `<span class="wbadge ${WATCH[jf.watch][1]}">${WATCH[jf.watch][0]}</span>${jf.total > 1 ? ` <span class="muted small">${jf.played}/${jf.total}</span>` : ''}` : '<span class="muted small">—</span>') + streamChips(e.streaming);
    return `<tr class="${on ? 'sel' : ''} ${e.deletable ? '' : 'locked-row'}" data-fpath="${esc(e.path)}">
      <td class="c-check">${e.deletable ? `<input type="checkbox" ${on ? 'checked' : ''}>` : ''}</td>
      <td class="title"><div class="tcell">${e.status !== 'mixed' ? posterImg(e.jellyfin?.id ? `/api/poster?jf=${encodeURIComponent(e.jellyfin.id)}` : `/api/poster?q=${encodeURIComponent(e.name)}`, 'thumb') : posterImg(null, 'thumb')}<div class="tmain">${e.dir ? (browse ? `<a href="#" data-go="${esc(e.path)}" class="dir">📁 ${esc(e.name)}</a>` : `📁 ${esc(e.name)}`) : esc(e.name)}
        ${!browse ? `<div class="sub">${esc(e.path.split('/').slice(0, -1).join('/') || '/')}</div>` : ''}
        ${e.why ? `<div class="sub" title="${esc(e.why)}">${esc(e.owner ? `→ ${e.owner.label}` : e.why)}</div>` : ''}</div></div></td>
      <td class="num"><b>${e.size == null ? `<a href="#" data-fsize="${esc(e.path)}">calculer</a>` : fmtSize(e.size)}</b></td>
      <td><span class="sbadge ${sc}">${sl}</span></td>
      <td>${jfTxt}</td>
      <td class="num small muted">${fmtDate(e.modified)}</td>
    </tr>`;
  }).join('') : '<tr><td colspan="6" class="empty">Rien à afficher ici.</td></tr>';
  updateFilesBar();
}

function updateFilesBar() {
  const n = files.sel.size;
  const size = [...files.sel.values()].reduce((s, e) => s + (e.size || 0), 0);
  $('#actionBar').classList.toggle('hidden', !n);
  $('#selTxt').innerHTML = `<b>${n}</b> fichier(s)/dossier(s) · <b>${fmtSize(size)}</b> libérés`;
  ['#monitorBtn', '#optimizeBtn'].forEach((s) => $(s).classList.toggle('hidden', !!n || $('#listView').classList.contains('hidden')));
}

$('#filesRows').addEventListener('click', async (e) => {
  const go = e.target.closest('[data-go]');
  if (go) { e.preventDefault(); files.sel.clear(); loadFiles(go.dataset.go); return; }
  const sz = e.target.closest('[data-fsize]');
  if (sz) {
    e.preventDefault();
    sz.textContent = '…';
    const r = await api('/api/files/size?path=' + encodeURIComponent(sz.dataset.fsize));
    const entry = files.data.entries.find((x) => x.path === sz.dataset.fsize);
    if (entry) entry.size = r.size;
    renderFiles();
    return;
  }
  const tr = e.target.closest('tr[data-fpath]');
  if (!tr) return;
  const entry = files.data.entries.find((x) => x.path === tr.dataset.fpath);
  if (!entry?.deletable) return;
  files.sel.has(entry.path) ? files.sel.delete(entry.path) : files.sel.set(entry.path, entry);
  renderFiles();
});
$('#filesCrumb').addEventListener('click', (e) => {
  const go = e.target.closest('[data-go]');
  if (go) { e.preventDefault(); files.sel.clear(); loadFiles(go.dataset.go); }
});

// Le bouton Supprimer de la barre sert aux deux vues
$('#deleteBtn').addEventListener('click', (e) => {
  if ($('#filesView').classList.contains('hidden')) return;
  e.stopImmediatePropagation();
  const list = [...files.sel.values()];
  $('#filesCount').textContent = `${list.length} élément(s)`;
  $('#filesSize').textContent = fmtSize(list.reduce((s, x) => s + (x.size || 0), 0));
  $('#filesList').innerHTML = list.map((x) => `<li>${x.dir ? '📁 ' : ''}${esc(x.path)} <span class="muted">${fmtSize(x.size || 0)}</span>${x.jellyfin ? ` <span class="small muted">(Jellyfin : ${WATCH[x.jellyfin.watch][0].toLowerCase()})</span>` : ''}</li>`).join('');
  $('#filesOk').textContent = status.dryRun ? 'Simuler la suppression' : 'Confirmer la suppression';
  $('#filesDlg').showModal();
}, true);

$('#filesDlg').addEventListener('close', async () => {
  if ($('#filesDlg').returnValue !== 'ok') return;
  try {
    const r = await post('/api/files/delete', { paths: [...files.sel.keys()] });
    const fails = r.results.filter((x) => !x.ok).length;
    $('#resTitle').textContent = r.dryRun ? 'Simulation (rien n\'a été supprimé)' : fails ? `${fails} erreur(s)` : 'Suppression terminée';
    $('#resList').innerHTML = r.results.map((x) => `<li class="${x.ok ? '' : 'ko'}"><b>${esc(x.title)}</b><br><span class="small">${x.steps.map(esc).join('<br>')}</span></li>`).join('');
    $('#resultDlg').showModal();
    if (!r.dryRun) files.sel.clear();
    await loadFiles();
  } catch (e) { alert('Erreur : ' + e.message); }
});

$('#clearSel').addEventListener('click', () => { files.sel.clear(); if (!$('#filesView').classList.contains('hidden')) renderFiles(); });

// Lien direct vers l'onglet Fichiers : http://localhost:8787/#fichiers
if (location.hash === '#fichiers') setTimeout(() => document.querySelector('#typeTabs [data-view="files"]').click(), 300);


// ------------------------------------------------------------ Streaming

const PROVIDER_SHORT = {
  'Amazon Prime Video': 'Prime Video', 'Amazon Prime Video with Ads': 'Prime Video', 'Disney Plus': 'Disney+',
  'Paramount Plus': 'Paramount+', 'Apple TV Plus': 'Apple TV+', 'Canal+ Ciné Séries': 'Canal+', 'Netflix basic with Ads': 'Netflix',
  'Netflix Standard with Ads': 'Netflix', 'HBO Max': 'Max',
};
const PROVIDER_CLASS = (n) => (/netflix/i.test(n) ? 'p-netflix' : /disney/i.test(n) ? 'p-disney' : /prime|amazon/i.test(n) ? 'p-prime'
  : /canal/i.test(n) ? 'p-canal' : /\bmax\b|hbo/i.test(n) ? 'p-max' : /apple/i.test(n) ? 'p-apple' : /paramount/i.test(n) ? 'p-paramount' : '');
const shortProvider = (n) => PROVIDER_SHORT[n] || n;

function streamChips(st, full = false) {
  if (!st || st.notFound) return '';
  const seen = new Set();
  const chip = (n, extra = '') => {
    const s = shortProvider(n);
    if (seen.has(s)) return '';
    seen.add(s);
    const mine = st.mine?.includes(n);
    return `<span class="pchip ${PROVIDER_CLASS(n)} ${mine ? 'mine' : ''}" title="${esc(n)}${mine ? ' (ton abonnement)' : ''}${extra}">${mine ? '★ ' : ''}${esc(s)}</span>`;
  };
  const list = (full ? st.flatrate : st.flatrate.slice(0, 4)).map((n) => chip(n, ' : inclus dans l\'abonnement')).join('');
  const free = (full ? st.free : st.free.slice(0, 1)).map((n) => chip(n, ' : gratuit avec publicité')).join('');
  return list || free ? `<div class="streams">${list}${free ? `<span class="pfree">${free}</span>` : ''}</div>` : '';
}

function mineChipsHtml() {
  const mine = new Set((cfgState.config.streaming?.mine || []).map((x) => x.toLowerCase()));
  const seen = (data?.providers || []).map((p) => p.name).filter((n) => !mine.has(n.toLowerCase()));
  return seen.length ? `<div class="pm-head"><span class="muted small">Plateformes vues dans ta liste : ${seen.slice(0, 12).map((n) => `<button type="button" class="ghost small-btn" data-mine-add="${esc(n)}">+ ${esc(shortProvider(n))}</button>`).join(' ')}</span></div>` : '';
}

// Après chaque chargement : complète les infos de streaming manquantes, puis recharge
let streamBusy = false;
async function refreshStreaming() {
  if (!status?.streaming || streamBusy || !data?.items?.length) return;
  streamBusy = true;
  const missing = data.items.filter((i) => !i.streaming).length;
  if (missing) $('#streamStatus').textContent = `Recherche des plateformes de streaming (${missing})…`;
  try {
    for (let round = 0; round < 3; round++) {
      const r = await post('/api/streaming/refresh');
      if (r.errors?.length) { $('#streamStatus').textContent = `Streaming : ${r.errors[0]}`; break; }
      if (!r.updated) break;
      streamBusy = false;
      await load(false);
      streamBusy = true;
      if (!r.missing) break;
    }
    if (!$('#streamStatus').textContent.startsWith('Streaming :')) $('#streamStatus').textContent = '';
  } catch (e) {
    $('#streamStatus').textContent = `Streaming : ${e.message}`;
  } finally {
    streamBusy = false;
  }
}


// ------------------------------------------------------------ Affiches et mosaïque

let viewMode = localStorage.getItem('sbm.view') === 'grid' ? 'grid' : 'list';
let showPosters = localStorage.getItem('sbm.posters') !== '0';

const posterUrl = (i) => `/api/poster?key=${encodeURIComponent(i.key)}`;

// Image d'affiche, avec un cadre neutre si elle est absente ou désactivée
function posterImg(src, cls) {
  if (!showPosters && cls === 'thumb') return '';
  if (!src) return `<span class="${cls} noimg"></span>`;
  return `<img class="${cls}" src="${src}" loading="lazy" alt="" onerror="this.onerror=null;this.removeAttribute('src');this.classList.add('noimg')">`;
}

function card(i) {
  const [wl, wc] = WATCH[i.watch];
  const jf = i.jellyfin;
  const on = selected.has(i.key);
  const canExpand = i.kind === 'series' && i.arr?.app === 'sonarr';
  return `<div class="card ${on ? 'sel' : ''}" data-key="${esc(i.key)}" title="${esc(i.title)}">
    <div class="poster">
      ${posterImg(showPosters ? posterUrl(i) : null, 'pimg')}
      <span class="pinit">${esc(i.title.replace(/[._]/g, ' ').slice(0, 40))}</span>
      <input type="checkbox" class="ccheck" ${on ? 'checked' : ''}>
      <span class="csize">${fmtSize(i.size)}</span>
      ${i.hdr ? `<span class="chdr">${i.hdr === 'DV' ? 'DV' : 'HDR'}</span>` : ''}
    </div>
    <div class="cbody">
      <div class="ctitle"><span class="kind k-${i.kind}">${KIND[i.kind]}</span>${esc(i.title)}${i.year ? ` <span class="muted">(${i.year})</span>` : ''}</div>
      <div class="cmeta"><span class="wbadge ${wc}">${wl}</span>${jf && jf.total > 1 ? ` <span class="muted small">${jf.played}/${jf.total}</span>` : ''}</div>
      <div class="cmeta">${suggestBadge(i)}</div>
      ${streamChips(i.streaming)}
      ${canExpand ? `<button type="button" class="ghost small-btn cep" data-episodes="${esc(i.key)}">Épisodes ▸</button>` : ''}
    </div>
  </div>`;
}

$('#grid').addEventListener('click', (e) => {
  const why = e.target.closest('[data-why]');
  if (why) { openWhy(why.dataset.why); return; }
  const ep = e.target.closest('[data-episodes]');
  if (ep) {
    // Les épisodes se gèrent dans la vue liste : on bascule et on déplie la série
    const key = ep.dataset.episodes;
    setViewMode('list');
    expanded.add(key);
    if (!details.get(key)?.seasons) loadDetail(key); else render();
    setTimeout(() => document.querySelector(`#rows tr[data-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 100);
    return;
  }
  const c = e.target.closest('.card[data-key]');
  if (!c) return;
  const key = c.dataset.key;
  selected.has(key) ? selected.delete(key) : selected.add(key);
  render();
});

function setViewMode(m) {
  viewMode = m;
  localStorage.setItem('sbm.view', m);
  document.querySelectorAll('[data-view-mode]').forEach((b) => b.classList.toggle('on', b.dataset.viewMode === m));
  render();
}
document.querySelectorAll('[data-view-mode]').forEach((b) => b.addEventListener('click', () => setViewMode(b.dataset.viewMode)));
document.querySelectorAll('[data-view-mode]').forEach((b) => b.classList.toggle('on', b.dataset.viewMode === viewMode));

$('#showPosters').checked = showPosters;
$('#showPosters').addEventListener('change', () => {
  showPosters = $('#showPosters').checked;
  localStorage.setItem('sbm.posters', showPosters ? '1' : '0');
  render();
  if (!$('#filesView').classList.contains('hidden')) renderFiles();
});
