// Historique d'envoi des torrents. Transmission ne donne que le total envoyé depuis
// toujours : l'app en garde un relevé (au plus un par heure, 35 jours) pour savoir
// combien chaque torrent a envoyé récemment, c.-à-d. s'il rapporte encore du ratio.

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const HOUR = 3600000;
const DAY = 86400000;
const KEEP = 35 * DAY;

export class UploadHistory {
  constructor(path) {
    this.path = path;
    this.data = {}; // hash -> [[horodatage, octets envoyés depuis toujours], ...]
    this.loaded = false;
  }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    if (this.path && existsSync(this.path)) {
      try { this.data = JSON.parse(await readFile(this.path, 'utf8')); } catch { this.data = {}; }
    }
  }

  // torrents : [{ hash, uploaded }]
  record(torrents, now = Date.now()) {
    let changed = false;
    const present = new Set();
    for (const t of torrents) {
      present.add(t.hash);
      const list = (this.data[t.hash] ||= []);
      const last = list[list.length - 1];
      if (!last || now - last[0] >= HOUR) { list.push([now, t.uploaded]); changed = true; }
      while (list.length > 2 && now - list[1][0] > KEEP) { list.shift(); changed = true; }
    }
    for (const h of Object.keys(this.data)) if (!present.has(h)) { delete this.data[h]; changed = true; }
    if (changed && this.path) writeFile(this.path, JSON.stringify(this.data)).catch(() => {});
  }

  // Octets envoyés sur les `days` derniers jours (ou depuis le 1er relevé si plus récent)
  recent(hash, uploadedNow, days = 7, now = Date.now()) {
    const list = this.data[hash];
    if (!list?.length) return { bytes: null, days: 0 };
    const since = now - days * DAY;
    // Relevé le plus récent qui date d'avant la fenêtre, sinon le plus ancien disponible
    let ref = list[0];
    for (const s of list) { if (s[0] <= since) ref = s; else break; }
    const covered = (now - ref[0]) / DAY;
    return { bytes: Math.max(0, uploadedNow - ref[1]), days: Math.round(covered * 10) / 10 };
  }
}
