# Seedbox Manager

**Fais le ménage sur ta seedbox depuis ton PC.** L'app croise ton client torrent, Sonarr, Radarr et Jellyfin pour te montrer ce qui prend de la place et ce que tu n'as jamais regardé. Tu supprimes proprement en un clic, et tu peux réencoder ce que tu gardes en H.265 / AV1 pour diviser sa taille par deux.

![Vue principale](docs/apercu.png)

> Pensé pour une seedbox type **seedbox.fr** (Transmission + Sonarr + Radarr + Jellyfin + WebDAV), mais fonctionne avec n'importe quelle installation qui expose ces services.

---

## Sommaire

- [Pourquoi cette app ?](#pourquoi-cette-app-)
- [Fonctionnalités](#fonctionnalités)
- [Prérequis](#prérequis)
- [Installation](#installation)
- [Premier lancement et configuration](#premier-lancement-et-configuration)
- [Utilisation](#utilisation)
- [Les profils d'encodage](#les-profils-dencodage)
- [Comment fonctionne l'optimisation](#comment-fonctionne-loptimisation)
- [Sécurité et vie privée](#sécurité-et-vie-privée)
- [Dépannage](#dépannage)
- [Pour aller plus loin](#pour-aller-plus-loin)

---

## Pourquoi cette app ?

Avec autobrr, Sonarr et Radarr, il est facile de récupérer automatiquement plein de séries « pour le ratio »… et de se retrouver avec un disque plein de contenus jamais regardés. Faire le tri à la main est pénible :

- **Supprimer un torrent ne libère souvent rien.** Sonarr/Radarr importent par *hardlink* : le fichier du torrent et celui de la bibliothèque sont les mêmes octets. Il faut supprimer **les deux**.
- **Supprimer un fichier sans prévenir Sonarr** le fait retélécharger.
- **On ne sait pas ce qu'on a regardé** sans aller fouiller dans Jellyfin.

Seedbox Manager fait tout ça au même endroit.

## Fonctionnalités

**Vue d'ensemble**
- Liste de tous les contenus, avec onglets Séries / Films / Torrents isolés, triable et filtrable.
- **Vue détaillée des séries** : saisons et épisodes, avec visionnage, taille, codec et torrent d'origine (épisode seul ou pack) pour chaque épisode.
- Pour chacun : taille réelle, statut de visionnage Jellyfin (*jamais regardé*, *commencé*, *terminé*, avec les épisodes vus), date d'ajout, ratio et durée de seed, codec vidéo.
- Jauge de l'espace disque réel et de ce que ta sélection libérerait.
- Suggestions automatiques : contenus jamais ouverts depuis plus de 30 jours.

**Suppression propre**
- Supprime en une fois le torrent et ses données (Transmission), puis la série ou le film avec ses fichiers (Sonarr / Radarr).
- **Suppression épisode par épisode** ou par saison, avec le calcul de la place réellement libérée (packs de saison pris en compte).
- Ajoute une exclusion d'import pour qu'il ne soit **pas retéléchargé**.
- Alerte si un torrent seede depuis moins de 7 jours (règles H&R des trackers privés).

**Optimisation (réencodage)**
- Réencode en **H.265 ou AV1** sur ton PC : la seedbox n'a pas besoin d'accès SSH.
- 7 profils au choix (CPU, GPU NVIDIA / AMD / Intel, AV1), avec **estimation du gain et du temps** pour ta sélection.
- Les estimations s'affinent avec **les vitesses mesurées sur ta machine**.
- Vérifications avant de remplacer quoi que ce soit : durée identique, taille reçue identique, gain suffisant.
- Audio, sous-titres et polices conservés. HDR et Dolby Vision laissés intacts.
- File d'attente persistante : pause, annulation, reprise après redémarrage.

**Confort**
- Écran de réglages intégré, avec bouton **Tester** par service et **détection automatique** des chemins WebDAV.
- Mode **Simulation** (par défaut) : rien n'est supprimé ni modifié tant que tu n'as pas basculé en **Réel**.
- Mode **démo** avec des données fictives, pour découvrir l'app sans rien connecter.
- Aucune dépendance npm : Node.js suffit.

## Prérequis

**Sur la seedbox** (seul Transmission est indispensable, le reste ajoute des fonctions) :

| Service | Sert à | Obligatoire ? |
|---|---|---|
| Transmission | lister / supprimer les torrents, ratio, espace disque | **Oui** |
| Sonarr / Radarr | regrouper par série/film, supprimer sans retéléchargement | Recommandé |
| Jellyfin | savoir ce que tu as regardé, codecs et durées | Recommandé |
| WebDAV | accéder aux fichiers pour l'optimisation | Pour l'optimisation |

**Sur ton PC** (Windows, macOS ou Linux) :

- [Node.js](https://nodejs.org) 20 ou plus récent.
- [ffmpeg](https://ffmpeg.org), seulement pour l'optimisation.
- De l'espace disque libre pour l'encodage : environ 2,5× la taille du plus gros fichier traité.

## Installation

### Windows

```powershell
winget install OpenJS.NodeJS.LTS
winget install Gyan.FFmpeg
git clone https://github.com/<ton-compte>/seedbox-manager.git
cd seedbox-manager
npm start
```

Ferme et rouvre le terminal après l'installation de Node.js pour que la commande `npm` soit reconnue. ffmpeg installé via winget est détecté automatiquement.

### macOS

```bash
brew install node ffmpeg
git clone https://github.com/<ton-compte>/seedbox-manager.git
cd seedbox-manager && npm start
```

### Linux (Debian / Ubuntu)

```bash
sudo apt install nodejs npm ffmpeg   # vérifie que node --version affiche 20 ou plus
git clone https://github.com/<ton-compte>/seedbox-manager.git
cd seedbox-manager && npm start
```

Il n'y a **pas de `npm install`** à faire : l'app n'a aucune dépendance.

## Premier lancement et configuration

1. Lance `npm start`, puis ouvre **http://localhost:8787**.
2. L'écran **Réglages** s'ouvre automatiquement. Remplis chaque bloc et clique sur **Tester** pour vérifier.
3. Clique sur **Enregistrer**. La liste se charge.

![Réglages](docs/reglages.png)

### Où trouver chaque information

| Champ | Où le trouver (exemple seedbox.fr) |
|---|---|
| Transmission : adresse, identifiant, mot de passe | Espace client → **Connexions → Remote (Transmission)**. L'adresse de l'interface web (`…/transmission/web/`) fonctionne aussi. |
| Sonarr : adresse + clé API | Adresse : Espace client → **URL d'accès**. Clé : dans Sonarr → *Settings → General → Security → API Key*. |
| Radarr : adresse + clé API | Pareil que Sonarr, dans Radarr. |
| Jellyfin : adresse + clé API | Clé : Jellyfin → *Tableau de bord → Clés API → +*. Crée une clé dédiée (ex. « Seedbox Manager ») plutôt que de réutiliser une clé existante. |
| Jellyfin : utilisateur | Ton nom d'utilisateur Jellyfin : c'est **ton** historique de visionnage qui est utilisé. |
| WebDAV | Espace client → **Connexions → WebDAV**. Sur seedbox.fr, c'est souvent `https://<serveur>.seedbox.fr/remote.php/dav/files/<identifiant>`. |

### La correspondance des chemins (WebDAV)

Sonarr, Radarr et Transmission voient les fichiers sous un chemin, par exemple `/downloads/complete/SERIES`. WebDAV les montre souvent ailleurs, par exemple `/Seedbox/SERIES`. L'app doit savoir passer de l'un à l'autre.

Clique sur **Détecter automatiquement** dans le bloc WebDAV. L'app récupère les dossiers de Sonarr et Radarr, les cherche dans WebDAV et remplit la correspondance, par exemple `/downloads/complete → /Seedbox`. Pense à **Enregistrer** ensuite.

### Le fichier `config.json`

Les réglages sont enregistrés dans `config.json`, à la racine du projet. Ce fichier contient tes mots de passe : il est **exclu de git** et ne doit jamais être partagé. Tu peux aussi le créer à la main à partir de [`config.example.json`](config.example.json).

## Utilisation

### Simulation ou Réel

Le sélecteur en haut à droite choisit le mode :

- **Simulation** (par défaut) : les suppressions sont seulement affichées. Les encodages sont faits en local et déposés dans `<dossier de travail>/apercu` pour que tu juges la qualité. **Rien n'est modifié sur la seedbox.**
- **Réel** : les actions sont appliquées. Passer en Réel demande une confirmation.

Une tâche d'encodage garde le mode avec lequel elle a démarré, même si tu changes de mode en cours de route.

### Lire la liste

| Colonne | Signification |
|---|---|
| Titre | Type (Série / Film / Torrent isolé), nom, et nom du torrent associé |
| Taille | Place réellement occupée (hardlinks pris en compte) |
| Visionnage | Statut Jellyfin et nombre d'épisodes vus |
| Ajouté | Ancienneté |
| Ratio · Seed | Ratio le plus bas des torrents associés, et nombre de jours de seed |
| Codec · Gain estimé | Codec vidéo, définition, et gain possible en réencodant |

Clique sur un en-tête pour trier, et sur une ligne pour la sélectionner. Les filtres « Suggestions de suppression » et « Optimisables » sont de bons points de départ.

### Onglets et vue par série

Les onglets **Tout / Séries / Films / Torrents isolés** filtrent la liste et affichent le nombre de contenus et la place occupée.

Pour une série gérée par Sonarr, la flèche **▸** déplie le détail **saison par saison**. Pour chaque épisode, tu vois :
- sa taille et son codec / sa qualité ;
- s'il a été regardé, et quand ;
- son torrent d'origine : *torrent seul* (un épisode) ou *pack* (une saison complète), avec le ratio.

Tu peux cocher des épisodes un par un, une saison entière (case de la saison), ou utiliser les raccourcis *les vus / tout / rien*. En bas du détail, l'app indique **ce que ta sélection libère vraiment**.

> **Pourquoi « libère 0 » sur certains épisodes ?** Avec les hardlinks, un épisode qui vient d'un **pack de saison** occupe la même place que sa copie dans le torrent. Tant que le pack seede, supprimer l'épisode de la bibliothèque ne libère rien. La place revient quand **tous** les épisodes du pack sont supprimés : l'app retire alors le pack de Transmission automatiquement.

Le détail affiche aussi les **torrents sans épisode dans la bibliothèque**, par exemple un import raté ou un épisode déjà supprimé à la main. Ils occupent de la place pour rien, et tu peux les cocher pour les supprimer.

Quand tu supprimes des épisodes :
1. le fichier est supprimé via Sonarr ;
2. l'épisode n'est **plus surveillé**, donc Sonarr ne le retélécharge pas ;
3. ses torrents sont retirés avec leurs données si plus aucun de leurs épisodes n'est dans la bibliothèque.

L'optimisation, elle, se fait par série ou par film entier.

### Supprimer

Sélectionne des contenus (et/ou des épisodes), puis clique sur **Supprimer…**. Tu peux choisir de supprimer :
- les torrents **et leurs données** dans Transmission ;
- la série ou le film dans Sonarr/Radarr, **avec ses fichiers** et une exclusion pour qu'il ne revienne pas.

> ⚠️ Si la corbeille de Sonarr/Radarr est désactivée (*Settings → Media Management → Recycling Bin*), la suppression est **définitive**.

### Optimiser

Sélectionne des contenus, puis clique sur **Optimiser…**. Choisis un profil : chaque profil affiche le **gain** et la **durée** estimés pour ta sélection. Les tâches s'ajoutent à la file **Encodage**, en haut de la page.

Avant d'optimiser en masse, fais ce test :
1. En mode **Simulation**, optimise un ou deux épisodes.
2. Ouvre les fichiers déposés dans `apercu` et vérifie la qualité.
3. Passe en **Réel**, optimise un seul contenu, puis vérifie qu'il se lit bien sur tes appareils Jellyfin (TV, téléphone, navigateur).

## Les profils d'encodage

| Profil | Encodeur | Gain typique | Vitesse* | Pour qui ? |
|---|---|---|---|---|
| **Équilibré** (par défaut) | x265 (CPU) | ~50 % | ~2,5× | Le bon choix dans 90 % des cas : différence invisible. |
| Qualité maximale | x265 lent | ~40 % | ~1,2× | Films et séries à garder longtemps. |
| Compact | x265 | ~60 % | ~2,8× | Séries « à regarder une fois ». Légère perte visible sur grand écran. |
| Rapide (GPU NVIDIA) | NVENC | ~40 % | ~6-10× | Gros volume à traiter vite. Fichiers plus gros qu'en x265. |
| Rapide (GPU AMD) | AMF | ~35 % | ~8× | Idem, avec une carte AMD (ou la puce graphique d'un Ryzen). |
| Rapide (GPU Intel) | Quick Sync | ~40 % | ~8× | Idem, avec un processeur Intel. |
| AV1 (expert) | SVT-AV1 | ~60 % | ~1,8× | Seulement si **tous** tes appareils lisent l'AV1. Sinon, Jellyfin devra transcoder. |

\* *En multiple du temps réel, pour du 1080p sur un PC récent : un épisode de 45 min à 2,5× prend environ 18 min. Seuls les profils réellement utilisables sur ton PC sont proposés : l'app teste chaque encodeur GPU au démarrage. Après quelques fichiers, l'app affiche **les vitesses et gains mesurés chez toi**.*

Le temps total inclut aussi les **transferts réseau** : chaque fichier est téléchargé puis renvoyé. Avec une connexion à 100 Mb/s, compte environ 1 min 30 par Go dans chaque sens.

## Comment fonctionne l'optimisation

Comme la seedbox ne permet généralement pas d'exécuter des programmes, tout passe par ton PC. Pour chaque fichier H.264 / XviD / MPEG-2 :

1. **Téléchargement** depuis la seedbox, via WebDAV, dans le dossier de travail.
2. **Analyse** : les fichiers déjà en H.265/AV1, ainsi que les fichiers HDR / Dolby Vision, sont ignorés.
3. **Réencodage** avec ffmpeg, en priorité basse pour que le PC reste utilisable. Audio, sous-titres et polices sont copiés sans perte.
4. **Vérifications** : la durée doit être identique et le gain d'au moins 20 % (réglable). Sinon, l'original est conservé.
5. **Envoi** sous un nom temporaire, puis contrôle de la taille reçue.
6. **Remplacement** de l'original. Dans le nom, `x264` devient `x265`.

Une fois un contenu terminé :
- son torrent est **retiré de Transmission**, car un fichier réencodé ne peut plus être seedé ;
- les copies du dossier de téléchargement sont supprimées, pour vraiment libérer la place ;
- Sonarr/Radarr et Jellyfin refont un scan.

## Sécurité et vie privée

- L'app tourne **uniquement sur ton PC** et n'écoute que sur `127.0.0.1` : elle n'est pas accessible depuis le réseau.
- Elle ne contacte que **tes** services, aux adresses que tu as saisies. Aucune donnée n'est envoyée ailleurs.
- Les mots de passe et clés API restent dans `config.json` et **ne sont jamais renvoyés au navigateur**.
- `config.json`, la file d'encodage et les journaux sont exclus de git.
- Toutes les actions sont journalisées dans `deletions.log` : suppressions, encodages, changements de mode.

## Dépannage

| Problème | Solution |
|---|---|
| `npm` n'est pas reconnu | Ferme et rouvre le terminal après avoir installé Node.js. |
| « Le port 8787 est déjà utilisé » | L'app tourne déjà dans un autre terminal, ou change le port dans Réglages → Général. |
| Test Transmission : « identifiants refusés » | Utilise les identifiants de *Remote (Transmission)*, pas ceux de ton compte seedbox. |
| Test : « connexion refusée » / « serveur introuvable » | Vérifie l'adresse et le port dans *URL d'accès* de ton espace seedbox. |
| Beaucoup de contenus « Inconnu de Jellyfin » | Renseigne l'utilisateur Jellyfin, et vérifie que la bibliothèque Jellyfin couvre ces dossiers. |
| Encodage : « introuvable : vérifie pathMap » | Relance **Détecter automatiquement** dans Réglages → WebDAV. |
| « ffmpeg introuvable » | Installe ffmpeg (voir [Installation](#installation)) puis relance l'app. |
| Un fichier optimisé ne se lit pas sur un appareil | L'appareil ne gère pas le HEVC (ou l'AV1). Jellyfin transcode alors sur la seedbox. Pour les vieux appareils, préfère ne pas optimiser. |
| Les estimations de temps semblent fausses | Elles s'ajustent automatiquement après quelques fichiers encodés. |

## Pour aller plus loin

### Essayer sans seedbox

```bash
npm run demo
```

Données fictives, rien n'est contacté. L'encodage fonctionne réellement sur des clips de test générés localement, si ffmpeg est installé.

### Fichiers créés par l'app

| Fichier | Contenu |
|---|---|
| `config.json` | Tes réglages (**secret**) |
| `queue.json` | La file d'encodage |
| `stats.json` | Vitesses et gains mesurés, pour les estimations |
| `deletions.log` | Journal de toutes les actions |
| `<dossier de travail>/apercu/` | Résultats des encodages en mode Simulation |

### Structure du projet

```
server.js            serveur HTTP local + API
lib/clients.js       Transmission, Sonarr/Radarr, Jellyfin
lib/library.js       croisement des données, suppressions
lib/episodes.js      détail par épisode, suppression épisode par épisode
lib/optimizer.js     file d'encodage
lib/ffmpeg.js        détection des encodeurs, analyse, réencodage
lib/presets.js       profils d'encodage (modifiables)
lib/webdav.js        client WebDAV
lib/settings.js      réglages, tests de connexion, détection des chemins
lib/mock.js          données de démo
public/              interface (HTML / CSS / JS, sans framework)
```

### Limites connues

- Clients torrent pris en charge : **Transmission** uniquement pour l'instant.
- Seuls les fichiers visibles par Sonarr, Radarr ou Transmission sont pris en compte. Les dossiers ajoutés à la main apparaissent dans la jauge comme « ailleurs ».
- Le réencodage d'un fichier en cours de lecture dans Jellyfin peut couper la lecture à la fin de l'envoi.

## Licence

[MIT](LICENSE) : libre d'utilisation et de modification.
