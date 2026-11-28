// Profils d'encodage proposés dans l'app.
// ratio : taille de sortie / taille d'entrée attendue pour une source H.264 1080p "web" typique.
// speed : vitesse attendue en multiple du temps réel (1080p) sur un PC récent.
// Ces valeurs servent d'estimation tant que l'app n'a pas mesuré ta propre machine
// (après quelques fichiers, les estimations utilisent tes mesures réelles).

export const PRESETS = [
  {
    id: 'x265-balanced',
    label: 'Équilibré',
    tag: 'Recommandé',
    encoder: 'libx265', preset: 'medium', quality: 22,
    ratio: 0.5, speed: 2.5,
    summary: 'H.265 sur le processeur. Très bon compromis taille / qualité, différence invisible à l\'œil.',
    pros: ['~50 % de place gagnée', 'Qualité quasi identique à l\'original', 'Lu par la quasi-totalité des TV et applis Jellyfin'],
    cons: ['Occupe le processeur pendant l\'encodage'],
  },
  {
    id: 'x265-quality',
    label: 'Qualité maximale',
    encoder: 'libx265', preset: 'slow', quality: 20,
    ratio: 0.58, speed: 1.2,
    summary: 'H.265 lent, pour les contenus que tu veux garder longtemps (films, séries préférées).',
    pros: ['Qualité visuellement identique, même sur grand écran', 'Grain et détails mieux préservés'],
    cons: ['~2× plus lent que « Équilibré »', 'Gain de place un peu plus faible (~40 %)'],
  },
  {
    id: 'x265-compact',
    label: 'Compact',
    encoder: 'libx265', preset: 'medium', quality: 25,
    ratio: 0.38, speed: 2.8,
    summary: 'H.265 plus compressé, pour les séries « à regarder une fois ».',
    pros: ['~60 % de place gagnée', 'Aussi rapide que « Équilibré »'],
    cons: ['Légère perte de détails visible sur grand écran ou scènes sombres'],
  },
  {
    id: 'nvenc',
    label: 'Rapide (GPU NVIDIA)',
    encoder: 'hevc_nvenc', quality: 26,
    ratio: 0.62, speed: 10,
    summary: 'H.265 sur la carte graphique NVIDIA. Pour traiter beaucoup de contenu vite.',
    pros: ['~4× plus rapide que le processeur', 'Le PC reste totalement utilisable'],
    cons: ['Fichiers ~25 % plus gros qu\'en x265 à qualité égale (~40 % de gain seulement)'],
  },
  {
    id: 'amf',
    label: 'Rapide (GPU AMD)',
    encoder: 'hevc_amf', quality: 24,
    ratio: 0.65, speed: 8,
    summary: 'H.265 sur une carte graphique AMD.',
    pros: ['Très rapide', 'Le PC reste utilisable'],
    cons: ['Compression moins efficace que x265 (~35 % de gain)'],
  },
  {
    id: 'qsv',
    label: 'Rapide (GPU Intel)',
    encoder: 'hevc_qsv', quality: 24,
    ratio: 0.6, speed: 8,
    summary: 'H.265 sur le GPU intégré Intel (Quick Sync).',
    pros: ['Très rapide, faible consommation'],
    cons: ['Compression moins efficace que x265 (~40 % de gain)'],
  },
  {
    id: 'av1',
    label: 'AV1 (expert)',
    encoder: 'libsvtav1', preset: '6', quality: 30,
    ratio: 0.4, speed: 1.8,
    summary: 'Codec le plus récent : encore plus petit, mais pas lu partout.',
    pros: ['~60 % de place gagnée à qualité égale à x265 « Équilibré »'],
    cons: ['Beaucoup de TV et box de moins de 3-4 ans ne le lisent pas : Jellyfin devra transcoder sur la seedbox', 'À réserver si tous tes appareils le supportent'],
  },
];

export const DEFAULT_PRESET = 'x265-balanced';

export const presetById = (id) => PRESETS.find((p) => p.id === id) || PRESETS.find((p) => p.id === DEFAULT_PRESET);
