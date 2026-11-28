// Explorateur de fichiers de la seedbox (via WebDAV), pour retrouver ce qui prend
// de la place hors torrents / Sonarr / Radarr. Seuls les éléments NON gérés peuvent
// être supprimés ici : ce qui est géré se supprime depuis la liste principale, pour
// que Transmission et Sonarr/Radarr restent cohérents.

const clean = (p) => '/' + String(p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
const inside = (p, root) => p === root || p.startsWith(root === '/' ? '/' : root + '/');

// Chemins (côté WebDAV) connus de l'app : contenus gérés et dossiers racine protégés
export function buildIndex(dav, overview, roots = []) {
  // Jellyfin : nom de dossier / fichier -> statut de visionnage
  const jf = new Map();
  for (const f of overview.jellyfinFolders || []) {
    jf.set(f.name.toLowerCase(), f);
    if (f.file) jf.set(f.file.toLowerCase(), f);
  }
  const managed = []; // { path, label, key }
  for (const it of overview.items) {
    if (it.arr?.path) managed.push({ path: clean(dav.toDav(it.arr.path)), label: it.title, key: it.key });
    for (const t of it.torrents) {
      if (t.dir && t.name) managed.push({ path: clean(dav.toDav(`${t.dir}/${t.name}`)), label: it.title, key: it.key });
    }
  }
  const protectedRoots = [...new Set(roots.filter(Boolean).map((r) => clean(dav.toDav(r))))];
  return { managed, protectedRoots, jf };
}

export function annotate(entry, index) {
  const p = clean(entry.path);
  const owner = index.managed.find((m) => inside(p, m.path));
  const contains = index.managed.filter((m) => m.path !== p && inside(m.path, p));
  const isRoot = index.protectedRoots.some((r) => inside(r, p)); // dossier racine ou l'un de ses parents
  let status;
  if (owner) status = 'managed';
  else if (contains.length || isRoot) status = 'mixed';
  else status = 'unmanaged';
  const jf = status !== 'managed' ? index.jf?.get(String(entry.name || '').toLowerCase()) : null;
  return {
    ...entry,
    status,
    jellyfin: jf ? { id: jf.id, title: jf.title, played: jf.played, total: jf.total, lastPlayed: jf.lastPlayed,
      watch: !jf.total ? 'unknown' : jf.played === 0 ? 'never' : jf.played >= jf.total ? 'watched' : 'partial' } : null,
    owner: owner ? { label: owner.label, key: owner.key } : null,
    containsCount: new Set(contains.map((m) => m.key)).size,
    deletable: status === 'unmanaged' && p !== '/',
    why: status === 'managed'
      ? `Géré par l'app (« ${owner.label} ») : supprime-le depuis la liste pour que Transmission et Sonarr/Radarr soient mis à jour.`
      : status === 'mixed'
        ? (isRoot ? 'Dossier utilisé par Transmission, Sonarr ou Radarr : protégé.' : `Contient ${new Set(contains.map((m) => m.key)).size} contenu(s) géré(s) : ouvre le dossier pour choisir.`)
        : null,
  };
}

export async function listFolder(dav, path, index) {
  const p = clean(path);
  const entries = (await dav.listDetailed(p)).map((e) => annotate(e, index));
  entries.sort((a, b) => (b.size ?? -1) - (a.size ?? -1) || a.name.localeCompare(b.name));
  return {
    path: p,
    parent: p === '/' ? null : clean(p.split('/').slice(0, -1).join('/')),
    entries,
    total: entries.reduce((s, e) => s + (e.size || 0), 0),
    unknownSizes: entries.filter((e) => e.size == null).length,
  };
}

// Tous les éléments non gérés, du plus gros au plus petit : on descend dans les dossiers
// "mixtes" (qui contiennent des contenus gérés) et on s'arrête aux éléments non gérés.
export async function scanUnmanaged(dav, index, { maxRequests = 120, maxDepth = 4 } = {}) {
  const found = [];
  let frontier = ['/'];
  let requests = 0;
  for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
    const next = [];
    for (let i = 0; i < frontier.length && requests < maxRequests; i += 6) {
      const batch = frontier.slice(i, i + 6);
      requests += batch.length;
      const lists = await Promise.all(batch.map((d) => dav.listDetailed(d).catch(() => [])));
      for (const list of lists) {
        for (const e of list.map((x) => annotate(x, index))) {
          if (e.status === 'unmanaged' && (e.size == null || e.size > 0)) found.push(e);
          else if (e.status === 'mixed' && e.dir) next.push(e.path);
        }
      }
    }
    frontier = next;
  }
  found.sort((a, b) => (b.size ?? -1) - (a.size ?? -1));
  return { entries: found, total: found.reduce((s, e) => s + (e.size || 0), 0), partial: requests >= maxRequests };
}

// Taille d'un dossier quand le serveur ne la donne pas (parcours limité)
export async function folderSize(dav, path, maxRequests = 400) {
  let total = 0, requests = 0, partial = false;
  const queue = [clean(path)];
  while (queue.length) {
    if (requests++ >= maxRequests) { partial = true; break; }
    const list = await dav.listDetailed(queue.shift()).catch(() => []);
    for (const e of list) {
      if (e.dir) { if (e.size != null) total += e.size; else queue.push(e.path); }
      else total += e.size || 0;
    }
  }
  return { size: total, partial };
}

export async function deletePaths(dav, paths, index, { dryRun, log }) {
  const results = [];
  for (const raw of paths) {
    const p = clean(raw);
    const a = annotate({ path: p, name: p.split('/').pop() }, index);
    if (!a.deletable) {
      results.push({ ok: false, title: p, steps: [`Refusé : ${a.why || 'élément protégé'}`] });
      continue;
    }
    if (dryRun) { results.push({ ok: true, title: p, steps: ['[simulation] supprimé'] }); continue; }
    try {
      await dav.delete(p);
      results.push({ ok: true, title: p, steps: ['supprimé'] });
    } catch (e) {
      results.push({ ok: false, title: p, steps: [`ÉCHEC : ${e.message}`] });
    }
  }
  results.forEach(log);
  return results;
}
