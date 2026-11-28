// Détection, analyse (ffprobe) et réencodage (ffmpeg).

import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

const run = promisify(execFile);

// winget installe ffmpeg sans toujours mettre à jour le PATH du processus courant :
// on cherche aussi dans le dossier des paquets winget.
function findWinget(exe) {
  const base = join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  if (!existsSync(base)) return null;
  for (const pkg of readdirSync(base).filter((d) => d.toLowerCase().startsWith('gyan.ffmpeg'))) {
    for (const sub of readdirSync(join(base, pkg))) {
      const p = join(base, pkg, sub, 'bin', exe);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

export async function detect(cfg = {}) {
  const ffmpeg = cfg.ffmpegPath || findWinget('ffmpeg.exe') || 'ffmpeg';
  const ffprobe = cfg.ffprobePath || findWinget('ffprobe.exe') || 'ffprobe';
  try {
    const { stdout } = await run(ffmpeg, ['-hide_banner', '-encoders'], { maxBuffer: 10e6 });
    await run(ffprobe, ['-version']);
    const listed = ['libx265', 'libsvtav1', 'hevc_nvenc', 'hevc_qsv', 'hevc_amf']
      .filter((e) => new RegExp(`\\s${e}\\s`).test(stdout));
    // Les builds ffmpeg listent les encodeurs GPU même sans la carte correspondante :
    // on fait un mini-encodage de test pour savoir lesquels fonctionnent vraiment.
    const works = async (e) => {
      if (!e.startsWith('hevc_')) return true;
      try {
        await run(ffmpeg, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=256x256:d=0.2', '-c:v', e, '-f', 'null', '-'], { timeout: 15000 });
        return true;
      } catch { return false; }
    };
    const ok = await Promise.all(listed.map(works));
    const encoders = listed.filter((_, i) => ok[i]);
    return { ok: true, ffmpeg, ffprobe, encoders };
  } catch {
    return { ok: false, ffmpeg, ffprobe, encoders: [] };
  }
}

export async function probe(ffprobe, file) {
  const { stdout } = await run(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { maxBuffer: 50e6 });
  const data = JSON.parse(stdout);
  const streams = data.streams || [];
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  return {
    duration: Number(data.format?.duration) || 0,
    size: Number(data.format?.size) || 0,
    video: video && {
      index: video.index,
      codec: video.codec_name,
      height: video.height,
      hdr: ['smpte2084', 'arib-std-b67'].includes(video.color_transfer),
      transfer: video.color_transfer || null,
      dolbyVision: (video.side_data_list || []).some((d) => /dovi|dolby/i.test(d.side_data_type || '')),
    },
    subtitleCodecs: streams.filter((s) => s.codec_type === 'subtitle').map((s) => s.codec_name),
  };
}

// Options communes : réduction 4K → 1080p, conservation des métadonnées HDR10
function extraArgs(enc, info) {
  const out = [];
  if (enc.downscale && info.video.height > 1080) out.push('-vf', 'scale=-2:1080:flags=lanczos');
  if (info.video.hdr) {
    out.push('-color_primaries', 'bt2020', '-color_trc', info.video.transfer || 'smpte2084', '-colorspace', 'bt2020nc');
  }
  return out;
}

function videoArgs(enc, info = { video: {} }) {
  const q = enc.quality;
  switch (enc.encoder) {
    case 'hevc_nvenc':
      return ['-c:v', 'hevc_nvenc', '-preset', 'p6', '-tune', 'hq', '-rc', 'vbr', '-cq', String(q ?? 26), '-b:v', '0',
        '-profile:v', 'main10', '-pix_fmt', 'p010le', '-spatial-aq', '1', '-temporal-aq', '1'];
    case 'hevc_qsv':
      return ['-c:v', 'hevc_qsv', '-preset', 'slower', '-global_quality', String(q ?? 24)];
    case 'hevc_amf':
      return ['-c:v', 'hevc_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', String(q ?? 24), '-qp_p', String(q ?? 24)];
    case 'libsvtav1':
      return ['-c:v', 'libsvtav1', '-preset', String(enc.preset ?? 6), '-crf', String(q ?? 30), '-pix_fmt', 'yuv420p10le'];
    case 'libx265':
    default:
      return ['-c:v', 'libx265', '-preset', enc.preset || 'medium', '-crf', String(q ?? 22),
        '-pix_fmt', 'yuv420p10le', '-x265-params', info.video.hdr
          // HDR10 : x265 doit écrire lui-même les métadonnées de couleur dans le flux
          ? `log-level=error:hdr10=1:repeat-headers=1:colorprim=bt2020:colormatrix=bt2020nc:transfer=${info.video.transfer || 'smpte2084'}`
          : 'log-level=error'];
  }
}

// Réencode la vidéo, copie l'audio, les sous-titres et les pièces jointes (polices) tels quels.
// Retourne { promise, kill }.
export function encode(ffmpeg, src, dst, info, enc, onProgress) {
  const args = ['-hide_banner', '-nostdin', '-y'];
  if (/\.avi$/i.test(src)) args.push('-fflags', '+genpts');
  args.push('-i', src,
    '-map', `0:${info.video.index}`, '-map', '0:a?', '-map', '0:s?', '-map', '0:t?',
    '-c', 'copy', ...videoArgs(enc, info), ...extraArgs(enc, info));
  // Les sous-titres MP4 (mov_text) ne passent pas en MKV : conversion en SRT
  if (info.subtitleCodecs.includes('mov_text')) args.push('-c:s', 'srt');
  args.push('-max_muxing_queue_size', '4096', '-progress', 'pipe:1', '-nostats', dst);

  const proc = spawn(ffmpeg, args, { windowsHide: true });
  // Priorité basse : le PC reste utilisable pendant l'encodage
  try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* ignore */ }

  let stderr = '';
  let buf = '';
  const state = {};
  proc.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000); });
  proc.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const [k, v] = buf.slice(0, i).trim().split('=');
      buf = buf.slice(i + 1);
      state[k] = v;
      if (k === 'progress') {
        const us = Number(state.out_time_us || state.out_time_ms) || 0;
        onProgress?.(info.duration ? Math.min(1, us / 1e6 / info.duration) : 0, parseFloat(state.speed) || 0);
      }
    }
  });
  const promise = new Promise((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg a échoué (code ${code}) : ${stderr.trim().split('\n').slice(-3).join(' ')}`))));
  });
  return { promise, kill: () => proc.kill() };
}
