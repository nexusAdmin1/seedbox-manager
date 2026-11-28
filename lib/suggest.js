// Suggestions de suppression : l'app ne supprime JAMAIS rien d'elle-même.
// Elle calcule pour chaque contenu des raisons de le supprimer (avec un poids)
// et des raisons de le garder, que l'interface affiche. La décision reste à l'utilisateur.

export const DEFAULT_SUGGEST = {
  unwatchedDays: 30, // jamais regardé depuis au moins N jours
  watchedDays: 60, // regardé en entier il y a au moins N jours
  abandonedDays: 90, // commencé puis plus touché depuis N jours
  inactiveDays: 30, // torrent sans activité depuis N jours
  bigGB: 40, // "gros volume" à partir de N Go
  protectUpGB: 1, // un torrent qui a envoyé ≥ N Go sur 7 jours "rapporte encore" : pas d'optimisation
  minScore: 2, // score à partir duquel un contenu est suggéré
};

const days = (iso, now) => (iso ? Math.floor((now - Date.parse(iso)) / 86400000) : null);
const plural = (n, s) => `${n} ${s}${n > 1 ? 's' : ''}`;

// Règle de seed applicable à un torrent : la plus spécifique (tracker) sinon la règle par défaut
export function seedRuleFor(torrent, rules = []) {
  const hosts = (torrent.trackers || []).map((h) => h.toLowerCase());
  return rules.find((r) => r.tracker && hosts.some((h) => h.includes(String(r.tracker).toLowerCase())))
    || rules.find((r) => !r.tracker)
    || { tracker: '', minDays: 0, minRatio: 0 };
}

// Un torrent a "fini son seed" si la durée minimum OU le ratio minimum est atteint
// (c'est la règle habituelle des trackers privés pour éviter un Hit & Run).
export function seedStatus(torrent, rules) {
  const rule = seedRuleFor(torrent, rules);
  const minDays = Number(rule.minDays) || 0;
  const minRatio = Number(rule.minRatio) || 0;
  const daysOk = torrent.seedingDays >= minDays;
  const ratioOk = minRatio > 0 && torrent.ratio >= minRatio;
  return {
    ok: daysOk || ratioOk,
    remainingDays: daysOk || ratioOk ? 0 : Math.max(0, minDays - torrent.seedingDays),
    rule: rule.tracker || 'règle par défaut',
    minDays, minRatio,
  };
}

export function applySuggestions(items, cfg = {}, seedRules = [], ignored = new Set(), now = Date.now()) {
  const c = { ...DEFAULT_SUGGEST, ...cfg };
  for (const it of items) {
    const reasons = []; // { label, detail, weight }
    const keep = []; // { label, detail, blocking }
    const add = (weight, label, detail) => reasons.push({ weight, label, detail });

    // --- Seed minimum (bloquant)
    const statuses = it.torrents.map((t) => ({ t, s: seedStatus(t, seedRules) }));
    it.torrents.forEach((t, i) => { t.seed = statuses[i].s; });
    const pending = statuses.filter((x) => !x.s.ok);
    it.seedOk = !pending.length;
    it.seedRemaining = pending.length ? Math.max(...pending.map((x) => x.s.remainingDays)) : 0;
    if (pending.length) {
      const worst = pending.sort((a, b) => b.s.remainingDays - a.s.remainingDays)[0];
      keep.push({
        blocking: true,
        label: `Seed minimum pas encore atteint (encore ${plural(worst.s.remainingDays, 'jour')})`,
        detail: `${worst.s.rule} : ${worst.s.minDays} j de seed${worst.s.minRatio ? ` ou ratio ${worst.s.minRatio}` : ''} demandés. Supprimer maintenant peut valoir un Hit & Run.`,
      });
    }

    // --- Visionnage
    const lastPlayedDays = days(it.jellyfin?.lastPlayed, now);
    if (it.watch === 'never' && it.ageDays >= c.unwatchedDays) {
      add(2, `Jamais regardé depuis ${it.ageDays} jours`, `Ajouté le ${new Date(it.added).toLocaleDateString('fr-FR')}, jamais ouvert dans Jellyfin.`);
    }
    if (it.watch === 'watched' && lastPlayedDays != null && lastPlayedDays >= c.watchedDays) {
      add(2, `Regardé en entier il y a ${lastPlayedDays} jours`, 'Tout a été vu : à garder seulement si tu comptes le revoir.');
    }
    if (it.watch === 'partial') {
      if (lastPlayedDays != null && lastPlayedDays >= c.abandonedDays) {
        add(1, `Commencé puis abandonné (dernier visionnage il y a ${lastPlayedDays} jours)`,
          it.jellyfin?.total > 1 ? `${it.jellyfin.played}/${it.jellyfin.total} épisodes vus.` : '');
      } else if (lastPlayedDays != null && lastPlayedDays < 21) {
        keep.push({ label: `En cours de visionnage (vu il y a ${plural(lastPlayedDays, 'jour')})`, detail: it.jellyfin?.total > 1 ? `${it.jellyfin.played}/${it.jellyfin.total} épisodes vus.` : '' });
      }
    }

    // --- Ratio / activité des torrents
    it.earning = false;
    if (it.torrents.length) {
      const inactive = Math.min(...it.torrents.map((t) => t.inactiveDays ?? 0));
      it.inactiveDays = inactive;
      const gb = (b) => `${(b / 2 ** 30).toFixed(1).replace('.', ',')} Go`;
      // Mesure fiable : ce qui a été envoyé sur 7 jours (dès qu'on a au moins 1 jour d'historique)
      if (it.up7d != null && it.upDays >= 1) {
        const span = it.upDays >= 7 ? '7 jours' : `${it.upDays.toFixed(0)} j (historique en cours)`;
        if (it.up7d >= c.protectUpGB * 2 ** 30) {
          it.earning = true;
          keep.push({ label: `Rapporte encore du ratio : ${gb(it.up7d)} envoyés sur ${span}`, detail: `Ratio ${it.ratio.toFixed(2)}. L'optimiser retirerait le torrent de Transmission.` });
        } else if (it.up7d === 0 && it.upDays >= 7 && inactive >= c.inactiveDays) {
          add(1, `Plus rien envoyé depuis ${inactive} jours`, 'Plus personne ne le télécharge : il ne rapporte plus de ratio.');
        } else if (it.up7d === 0 && it.upDays >= 7) {
          add(1, 'Rien envoyé ces 7 derniers jours', 'Il ne rapporte presque plus de ratio.');
        }
      } else if (inactive >= c.inactiveDays) {
        add(1, `Torrent${it.torrents.length > 1 ? 's' : ''} inactif${it.torrents.length > 1 ? 's' : ''} depuis ${inactive} jours`, 'Plus personne ne le télécharge : il ne rapporte plus de ratio.');
      } else {
        // Pas encore d'historique : moyenne envoyée par semaine depuis le début du seed,
        // en ne comptant que les torrents actifs ces 2 derniers jours
        const weekly = it.torrents
          .filter((t) => (t.inactiveDays ?? 99) <= 2)
          .reduce((s, t) => s + ((t.uploaded || 0) / Math.max(1, t.seedingDays || 1)) * 7, 0);
        if (weekly >= c.protectUpGB * 2 ** 30) {
          it.earning = true;
          keep.push({ label: `Rapporte encore du ratio (~${gb(weekly)} par semaine en moyenne)`, detail: `Ratio ${it.ratio.toFixed(2)}, actif ces derniers jours. Estimation provisoire : le volume réellement envoyé sur 7 jours sera mesuré d'ici quelques jours.` });
        }
      }
    } else {
      it.inactiveDays = null;
      if (it.kind !== 'torrent' && it.watch !== 'partial') add(1, 'Plus aucun torrent : ne rapporte rien au ratio', 'Le fichier est seulement dans la bibliothèque.');
    }

    // --- Divers
    if (it.kind === 'torrent' && !it.jellyfin) {
      add(1, 'Hors bibliothèque', 'Ni dans Sonarr/Radarr ni reconnu par Jellyfin : tu ne le vois probablement pas dans tes applis.');
    }
    if (it.extraBytes > 0) {
      const n = it.torrents.filter((t) => t.unlinked).length;
      add(2, `${n > 1 ? `${n} torrents` : 'Un torrent'} d'une autre version : ${Math.round(it.extraBytes / 2 ** 30)} Go en double`,
        'Le fichier de la bibliothèque a été remplacé (meilleure version) mais l\'ancien torrent seede toujours avec ses propres données. Tu peux supprimer seulement ces torrents et garder le film.');
    }
    // Disponible en streaming : tu pourras le (re)voir sans le garder sur la seedbox
    const st = it.streaming;
    if (st?.mine?.length) {
      add(2, `Disponible sur ${st.mine.join(', ')} (ton abonnement)`, 'Inclus dans un abonnement que tu as : inutile de le garder sur la seedbox pour le regarder.');
    } else if (st?.flatrate?.length) {
      add(1, `Disponible en streaming : ${st.flatrate.slice(0, 3).join(', ')}${st.flatrate.length > 3 ? '…' : ''}`, 'Inclus dans ces abonnements (France). Indique tes abonnements dans les Réglages pour que ça compte davantage.');
    } else if (st?.free?.length) {
      add(1, `Gratuit en streaming : ${st.free.slice(0, 3).join(', ')}`, 'Disponible gratuitement (avec publicité) sur ces plateformes.');
    }
    if (it.duplicates?.length) {
      add(2, 'Doublon possible', `Même titre ailleurs : ${it.duplicates.join(' · ')}`);
    }
    if (it.size >= c.bigGB * 2 ** 30 && it.watch !== 'watched' && it.watch !== 'partial') {
      add(1, `Gros volume (${Math.round(it.size / 2 ** 30)} Go)`, it.maxHeight > 1080 ? 'Version 4K : la 1080p pèse souvent 4 à 8× moins.' : 'Supprimer ce contenu libère beaucoup de place d\'un coup.');
    }
    if (it.arr && it.arr.monitored === false && it.watch === 'never') {
      add(1, 'Plus suivi par Sonarr/Radarr', 'Tu as déjà arrêté de le suivre et ne l\'as jamais regardé.');
    }
    if (it.seriesStatus === 'ended' && it.watch === 'never') {
      add(0, 'Série terminée', 'Aucun nouvel épisode ne viendra s\'ajouter.');
    }

    // --- Optimisation : elle retire le torrent, donc on la bloque tant qu'il est utile au seed
    it.optimizeBlock = !it.torrents.length ? null
      : !it.seedOk ? { code: 'seed', label: `Seed minimum pas atteint (encore ${plural(it.seedRemaining, 'jour')})`, detail: 'Optimiser retirerait le torrent : risque de Hit & Run.' }
        : it.earning ? { code: 'earning', label: 'Rapporte encore du ratio', detail: it.up7d != null && it.upDays >= 1 ? `${(it.up7d / 2 ** 30).toFixed(1)} Go envoyés récemment.` : 'Torrent actif ces derniers jours.' }
          : null;

    // Un contenu que tu regardes en ce moment compte 2 points de moins
    const watching = keep.some((k) => k.label.startsWith('En cours de visionnage'));
    const score = Math.max(0, reasons.reduce((s, r) => s + r.weight, 0) - (watching ? 2 : 0));
    const blocked = keep.some((k) => k.blocking);
    const isIgnored = ignored.has(it.key);
    it.suggest = { score, reasons: reasons.sort((a, b) => b.weight - a.weight), keep, blocked, ignored: isIgnored };
    it.suggestDelete = score >= c.minScore && !blocked && !isIgnored;
  }
  return items;
}

// "Le Grand Film 2019 MULTi 1080p" -> "le grand film|2019" (null si épisode de série)
export function titleKey(name, year) {
  const s = String(name || '');
  if (/S\d{1,2}E\d{1,3}/i.test(s) || /\bS\d{1,2}\b/i.test(s)) return null;
  if (year) return `${norm(s.replace(/\(\d{4}\)\s*$/, ''))}|${year}`;
  const m = /^(.*?)[\s._\-([]+((?:19|20)\d{2})(?:[\s._\-)\]]|$)/.exec(s);
  return m && m[1].length >= 2 ? `${norm(m[1])}|${m[2]}` : null;
}

function norm(s) {
  return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

// Repère les films présents plusieurs fois (Radarr + torrent isolé, deux torrents isolés…)
export function markDuplicates(items) {
  const groups = new Map();
  for (const it of items) {
    if (it.kind === 'series') continue;
    const k = it.kind === 'movie' ? titleKey(it.title, it.year) : titleKey(it.title);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    for (const it of list) {
      it.duplicates = list.filter((x) => x !== it).map((x) => `${x.kind === 'movie' ? 'Radarr' : 'torrent'} « ${x.title} » (${Math.round(x.size / 2 ** 30)} Go)`);
    }
  }
}
