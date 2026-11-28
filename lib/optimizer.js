// File d'attente de réencodage.
// Pour chaque fichier : téléchargement WebDAV -> réencodage H.265 local -> vérification
// -> renvoi sur la seedbox -> remplacement de l'original.
// Une fois un contenu terminé : le torrent est retiré (un fichier réencodé ne peut plus
// être seedé), ses copies dans le dossier de téléchargement sont supprimées pour libérer
// la place (hardlinks), puis Sonarr/Radarr et Jellyfin sont rescannés.

import { readFile, writeFile, mkdir, rm, rename, stat, statfs } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { probe, encode } from './ffmpeg.js';
import { PRESETS, DEFAULT_PRESET, presetById } from './presets.js';

const OLD_CODEC = /^(x264|h\.?264|avc|xvid|divx|mpeg-?[124]|vc-?1|wmv|msmpeg)/i;
const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|ts|m2ts|wmv|mov)$/i;
const ACTIVE = ['download', 'encode', 'upload', 'replace'];

const baseName = (p) => p.replace(/\/+$/, '').split('/').pop();
const dirOf = (p) => p.replace(/\/[^/]*$/, '');

export function newFileName(name, tag = 'x265') {
  return name
    .replace(VIDEO_EXT, '')
    .replace(/(?<![a-z0-9])(x264|h\.?264|avc)(?![a-z0-9])/gi, tag)
    + '.mkv';
}

// Profil des tâches créées avant l'arrivée des profils
const LEGACY_ENCODING = { presetId: DEFAULT_PRESET, encoder: 'libx265', preset: 'medium', quality: 22 };

export class Optimizer {
  constructor({ services, webdav, ff, encoding, dryRun, root, queueFile = 'queue.json', statsFile = 'stats.json', log }) {
    this.svc = services;
    this.dav = webdav;
    this.ff = ff;
    this.root = root;
    this.setEncoding(encoding);
    this.dryRun = dryRun;
    this.queuePath = join(root, queueFile);
    this.statsPath = join(root, statsFile);
    this.stats = { presets: {}, net: { dlBytes: 0, dlSecs: 0, ulBytes: 0, ulSecs: 0 } };
    this.log = log;
    this.jobs = [];
    this.paused = false;
    this.current = null; // { jobId, kill, abort }
  }

  // Réglages modifiables à chaud depuis l'app
  setEncoding(encoding = {}) {
    this.enc = { minSavingPct: 20, presetId: DEFAULT_PRESET, ...encoding };
    this.workDir = this.enc.workDir || join(this.root, 'work');
  }

  // Profils utilisables sur ce PC, avec vitesse / ratio mesurés quand on en a
  presets() {
    return PRESETS.map((p) => {
      const m = this.stats.presets[p.id];
      return {
        ...p,
        available: this.ff.encoders.includes(p.encoder),
        measured: m?.n || 0,
        speed: m?.n ? m.speedSum / m.n : p.speed,
        ratio: m?.n ? m.ratioSum / m.n : p.ratio,
      };
    });
  }

  recordStats(presetId, f, dl, ul) {
    const s = this.stats;
    if (dl) { s.net.dlBytes += dl.bytes; s.net.dlSecs += dl.secs; }
    if (ul) { s.net.ulBytes += ul.bytes; s.net.ulSecs += ul.secs; }
    if (f?.encSpeed && f.newSize) {
      const m = (s.presets[presetId] ||= { n: 0, speedSum: 0, ratioSum: 0 });
      m.n++;
      m.speedSum += f.encSpeed;
      m.ratioSum += f.newSize / f.size;
    }
    writeFile(this.statsPath, JSON.stringify(s, null, 1)).catch(() => {});
  }

  async init() {
    if (existsSync(this.statsPath)) {
      try { this.stats = { ...this.stats, ...JSON.parse(await readFile(this.statsPath, 'utf8')) }; } catch { /* ignore */ }
    }
    if (existsSync(this.queuePath)) {
      this.jobs = JSON.parse(await readFile(this.queuePath, 'utf8'));
      for (const j of this.jobs) {
        if (j.status === 'running') j.status = 'pending';
        for (const f of j.files) if (ACTIVE.includes(f.status)) { f.status = 'pending'; f.progress = 0; }
      }
    }
    this.loop();
  }

  save() {
    return writeFile(this.queuePath, JSON.stringify(this.jobs, null, 1)).catch(() => {});
  }

  status() {
    return {
      ready: !!(this.ff.ok && this.dav),
      ffmpeg: this.ff.ok,
      webdav: !!this.dav,
      dryRun: this.dryRun,
      paused: this.paused,
      schedule: this.enc.schedule,
      waitingSchedule: !this.inWindow() && this.jobs.some((j) => j.status === 'pending'),
      defaultPreset: this.enc.presetId,
      presets: this.presets(),
      net: {
        down: this.stats.net.dlSecs > 5 ? this.stats.net.dlBytes / this.stats.net.dlSecs : null,
        up: this.stats.net.ulSecs > 5 ? this.stats.net.ulBytes / this.stats.net.ulSecs : null,
      },
      workDir: this.workDir,
      jobs: this.jobs,
    };
  }

  // ------------------------------------------------------------ Planification

  async plan(item, encoding = {}) {
    let files = [];
    if (item.arr) {
      const client = this.svc[item.arr.app];
      if (!client) throw new Error(`${item.arr.app} non configuré`);
      files = (await client.files(item.arr.id))
        // Codec ancien, ou fichier 4K si l'option « 4K → 1080p » est choisie
        .filter((f) => !f.codec || OLD_CODEC.test(f.codec) || (encoding.downscale && f.height > 1080))
        .filter((f) => !f.dv) // Dolby Vision : jamais réencodé
        .map((f) => ({ remote: f.path, size: f.size, codec: f.codec }));
    } else {
      const [t] = await this.svc.transmission.torrentFiles(item.torrents.map((t) => t.hash));
      files = (t?.files || [])
        .filter((f) => VIDEO_EXT.test(f.path) && !/sample/i.test(baseName(f.path)))
        .map((f) => ({ remote: f.path, size: f.size, codec: null }));
    }
    return files.map((f) => ({
      ...f,
      name: baseName(f.remote),
      status: 'pending',
      progress: 0,
      speed: 0,
      newSize: null,
      message: '',
    }));
  }

  // Encodage autorisé maintenant ? (plage horaire facultative, ex. 01:00 → 08:00)
  inWindow(now = new Date()) {
    const s = this.enc.schedule;
    if (!s?.enabled) return true;
    const toMin = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };
    const cur = now.getHours() * 60 + now.getMinutes();
    const a = toMin(s.start), b = toMin(s.end);
    return a <= b ? cur >= a && cur < b : cur >= a || cur < b;
  }

  async enqueue(items, presetId, options = {}) {
    const p = presetById(presetId || this.enc.presetId);
    if (!this.ff.encoders.includes(p.encoder)) throw new Error(`L'encodeur ${p.encoder} n'est pas disponible sur ce PC`);
    const encoding = {
      presetId: p.id, label: p.label, encoder: p.encoder, preset: p.preset, quality: p.quality,
      downscale: !!options.downscale, // 4K → 1080p
      includeHdr: !!options.includeHdr, // réencoder aussi le HDR10 (Dolby Vision toujours ignoré)
    };
    if (encoding.downscale) encoding.label += ' · 4K→1080p';
    if (encoding.includeHdr) encoding.label += ' · HDR10';
    const added = [];
    this.lastSkipped = [];
    for (const it of items) {
      // Torrent encore utile au seed : pas d'optimisation sauf si l'utilisateur a forcé CE contenu
      if (it.optimizeBlock && !(options.forceKeys || []).includes(it.key)) {
        this.lastSkipped.push({ title: it.title, reason: it.optimizeBlock.label });
        continue;
      }
      if (this.jobs.some((j) => j.key === it.key && ['pending', 'running'].includes(j.status))) continue;
      if (it.optimizeBlock) this.log(`FORCÉ\t${it.title}\t${it.optimizeBlock.label}`);
      const job = {
        id: randomUUID(),
        key: it.key,
        title: it.title,
        arr: it.arr ? { app: it.arr.app, id: it.arr.id, path: it.arr.path } : null,
        torrents: it.torrents.map((t) => t.hash),
        encoding,
        status: 'pending',
        createdAt: new Date().toISOString(),
        files: [],
        message: '',
      };
      try {
        job.files = await this.plan(it, encoding);
        if (!job.files.length) { job.status = 'done'; job.message = 'Rien à optimiser (déjà en H.265/AV1)'; }
      } catch (e) {
        job.status = 'error';
        job.message = e.message;
      }
      this.jobs.push(job);
      added.push(job);
    }
    await this.save();
    this.kick();
    return added;
  }

  cancel(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return;
    if (['pending', 'running'].includes(job.status)) {
      job.status = 'cancelled';
      job.message = 'Annulé';
      if (this.current?.jobId === id) { this.current.kill?.(); this.current.abort?.abort(); }
    }
    this.save();
  }

  remove(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (job && job.status !== 'running') this.jobs = this.jobs.filter((j) => j !== job);
    this.save();
  }

  clearFinished() {
    this.jobs = this.jobs.filter((j) => ['pending', 'running'].includes(j.status));
    this.save();
  }

  setPaused(p) {
    this.paused = !!p;
    if (!p) this.kick();
  }

  // ------------------------------------------------------------ Exécution

  kick() {
    this._wake?.();
  }

  async loop() {
    for (;;) {
      const job = !this.paused && this.inWindow() && this.status().ready && this.jobs.find((j) => j.status === 'pending');
      if (!job) {
        await new Promise((r) => { this._wake = r; setTimeout(r, 30_000); });
        continue;
      }
      await this.runJob(job).catch((e) => { job.status = 'error'; job.message = e.message; });
      this.current = null;
      await this.save();
    }
  }

  async runJob(job) {
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    // Le mode est figé au démarrage de la tâche : changer de mode en cours de route
    // n'applique pas à moitié une simulation sur la seedbox.
    if (job.dryRun === undefined) job.dryRun = this.dryRun;
    const replaced = [];
    for (const f of job.files) {
      if (job.status !== 'running') return;
      if (this.paused) { job.status = 'pending'; return; }
      if (!this.inWindow()) { job.status = 'pending'; job.message = 'En attente de la plage horaire d\'encodage'; return; }
      if (f.status !== 'pending') {
        if (f.status === 'done' && f.newRemote) replaced.push(f);
        continue;
      }
      try {
        await this.runFile(job, f);
        if (f.status === 'done' && f.newRemote) replaced.push(f);
      } catch (e) {
        if (job.status !== 'running') { f.status = 'pending'; f.progress = 0; return; }
        f.status = 'error';
        f.message = e.message;
      }
      await this.save();
    }

    if (!job.dryRun && replaced.length) await this.finalize(job, replaced);

    const errors = job.files.filter((f) => f.status === 'error').length;
    const saved = job.files.reduce((s, f) => s + (f.newSize != null ? f.size - f.newSize : 0), 0);
    job.saved = saved;
    job.status = errors ? 'error' : 'done';
    job.finishedAt = new Date().toISOString();
    job.message = [
      job.dryRun ? 'Simulation : fichiers encodés gardés en local, rien n\'a été modifié sur la seedbox' : '',
      errors ? `${errors} fichier(s) en erreur` : '',
      job.message,
    ].filter(Boolean).join(' · ');
    this.log(`${job.status.toUpperCase()}\t${job.title}\t${job.files.length} fichier(s), ${Math.round(saved / 2 ** 30)} Go gagnés${job.dryRun ? ' (simulation)' : ''}`);
  }

  async runFile(job, f) {
    const abort = new AbortController();
    this.current = { jobId: job.id, abort };
    const davPath = this.dav.toDav(f.remote);
    const tag = `${job.id.slice(0, 8)}-${job.files.indexOf(f)}`;
    const src = join(this.workDir, `${tag}${extname(f.name) || '.mkv'}`);
    const out = join(this.workDir, `${tag}.out.mkv`);
    const cleanup = () => Promise.all([rm(src, { force: true }), rm(out, { force: true })]);

    const enc = job.encoding || LEGACY_ENCODING;
    try {
      await mkdir(this.workDir, { recursive: true });
      // Espace disque local : source + sortie
      const fsInfo = await statfs(this.workDir);
      if (fsInfo.bavail * fsInfo.bsize < f.size * 2.2) throw new Error(`Pas assez de place dans ${this.workDir}`);

      // 1. Téléchargement
      f.status = 'download';
      const t0 = Date.now();
      await this.dav.download(davPath, src, (done, total) => {
        f.progress = total ? done / total : 0;
        f.speed = done / Math.max(1, (Date.now() - t0) / 1000);
      }, abort.signal);

      f.size = (await stat(src)).size;
      this.recordStats(enc.presetId, null, { bytes: f.size, secs: (Date.now() - t0) / 1000 });

      // 2. Analyse
      const info = await probe(this.ff.ffprobe, src);
      if (!info.video) throw new Error('Aucune piste vidéo trouvée');
      f.codec = info.video.codec;
      const shrink4k = enc.downscale && info.video.height > 1080;
      if (['hevc', 'av1', 'vp9'].includes(info.video.codec) && !shrink4k) {
        f.status = 'skipped'; f.message = `Déjà en ${info.video.codec}`; return;
      }
      if (info.video.dolbyVision) {
        f.status = 'skipped'; f.message = 'Dolby Vision : ignoré (impossible à réencoder sans perdre l\'image DV)'; return;
      }
      if (info.video.hdr && !enc.includeHdr) {
        f.status = 'skipped'; f.message = 'HDR : ignoré (coche « Inclure le HDR10 » pour le réencoder)'; return;
      }

      // 3. Réencodage
      f.status = 'encode';
      f.progress = 0;
      const job2 = encode(this.ff.ffmpeg, src, out, info, enc, (p, speed) => { f.progress = p; f.speed = speed; });
      this.current.kill = job2.kill;
      await job2.promise;
      f.encSpeed = f.speed;

      // 4. Vérifications
      const res = await probe(this.ff.ffprobe, out);
      if (!res.video || Math.abs(res.duration - info.duration) > Math.max(2, info.duration * 0.01)) {
        throw new Error(`Durée incohérente après encodage (${Math.round(res.duration)} s au lieu de ${Math.round(info.duration)} s)`);
      }
      const srcSize = info.size || f.size;
      if (res.size > srcSize * (1 - this.enc.minSavingPct / 100)) {
        f.status = 'skipped';
        f.message = `Gain insuffisant (${Math.round((1 - res.size / srcSize) * 100)} %) : original conservé`;
        return;
      }
      f.newSize = res.size;
      // Les mesures servent aux estimations du profil : on ne garde que les encodages "classiques"
      if (!enc.downscale && !info.video.hdr) this.recordStats(enc.presetId, f);
      const newName = newFileName(f.name, enc.encoder === 'libsvtav1' ? 'AV1' : 'x265');

      if (job.dryRun) {
        const dir = join(this.workDir, 'apercu');
        await mkdir(dir, { recursive: true });
        await rename(out, join(dir, newName));
        f.status = 'done';
        f.message = `Simulation : résultat dans ${join(dir, newName)}`;
        return;
      }

      // 5. Envoi sous un nom temporaire, puis vérification de la taille reçue
      f.status = 'upload';
      f.progress = 0;
      const dir = dirOf(davPath);
      const newDav = `${dir}/${newName}`;
      const partDav = `${newDav}.sbm-part`;
      const t1 = Date.now();
      await this.dav.upload(out, partDav, (done, total) => {
        f.progress = done / total;
        f.speed = done / Math.max(1, (Date.now() - t1) / 1000);
      }, abort.signal);
      this.recordStats(enc.presetId, null, null, { bytes: res.size, secs: (Date.now() - t1) / 1000 });
      const remoteSize = await this.dav.size(partDav);
      if (remoteSize !== res.size) {
        await this.dav.delete(partDav).catch(() => {});
        throw new Error(`Taille envoyée incorrecte (${remoteSize} au lieu de ${res.size})`);
      }

      // 6. Remplacement de l'original
      f.status = 'replace';
      await this.dav.delete(davPath);
      await this.dav.move(partDav, newDav);
      f.newRemote = `${dirOf(f.remote)}/${newName}`;
      f.newDav = newDav;
      f.oldDav = davPath;
      f.status = 'done';
      f.message = `Remplacé par ${newName}`;
    } finally {
      await cleanup();
    }
  }

  async finalize(job, replaced) {
    const notes = [];
    const protectedPaths = new Set(replaced.flatMap((f) => [f.newDav, f.oldDav]));
    const libDir = job.arr?.path ? this.dav.toDav(job.arr.path).replace(/\/+$/, '') + '/' : null;

    if (job.torrents.length && this.svc.transmission) {
      try {
        const torrents = await this.svc.transmission.torrentFiles(job.torrents);
        // On retire le torrent sans toucher aux données, puis on supprime nous-mêmes
        // les copies du dossier de téléchargement (jamais celles de la bibliothèque).
        await this.svc.transmission.remove(job.torrents, false);
        notes.push(`${job.torrents.length} torrent(s) retiré(s) de Transmission`);
        if (job.arr) {
          let n = 0;
          for (const t of torrents) {
            for (const tf of t.files) {
              const p = this.dav.toDav(tf.path);
              if (protectedPaths.has(p) || (libDir && p.startsWith(libDir))) continue;
              try { await this.dav.delete(p); n++; } catch { /* déjà absent */ }
            }
          }
          if (n) notes.push(`${n} copie(s) de téléchargement supprimée(s)`);
        }
      } catch (e) {
        notes.push(`Nettoyage torrent incomplet : ${e.message}`);
      }
    }
    if (job.arr && this.svc[job.arr.app]) {
      await this.svc[job.arr.app].rescan(job.arr.id).catch(() => {});
    }
    await this.svc.jellyfin?.refreshLibrary().catch(() => {});
    job.message = notes.join(' · ');
  }
}
