# Seedbox Manager

**Fais le ménage sur ta seedbox depuis ton PC.** L'app croise ton client torrent, Sonarr, Radarr et Jellyfin pour te montrer ce qui prend de la place, ce que tu n'as jamais regardé et ce qui traîne sans être géré. Elle **te suggère** quoi supprimer en expliquant pourquoi, mais c'est **toujours toi qui décides** : rien n'est jamais supprimé automatiquement. Elle peut aussi réencoder ce que tu gardes en H.265 / AV1 pour diviser sa taille par deux.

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
  - [Simulation ou Réel](#simulation-ou-réel)
  - [Les suggestions de suppression](#les-suggestions-de-suppression)
  - [Filtres et tris](#filtres-et-tris)
  - [Vue par série et épisodes](#vue-par-série-et-épisodes)
  - [Fichiers hors gestion](#fichiers-hors-gestion)
  - [Supprimer](#supprimer)
  - [Ne plus suivre](#ne-plus-suivre)
  - [Optimiser](#optimiser)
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
- **Une partie de l'espace est invisible** : imports manuels, anciens imports, restes de torrents… Sur une seedbox réelle, l'app a retrouvé près d'1 To de fichiers inconnus de Sonarr et Radarr.

Seedbox Manager regroupe tout ça au même endroit.

## Fonctionnalités

**Vue d'ensemble**
- Onglets **Tout / Séries / Films / Torrents isolés / Fichiers hors gestion**, avec le nombre de contenus et la place occupée.
- Pour chaque contenu : taille réelle, visionnage Jellyfin (*jamais regardé*, *commencé*, *terminé*), date d'ajout, ratio, seed restant, inactivité du torrent, codec / HDR, taille par épisode.
- **Affiches** des séries et films : miniatures dans la liste, et un **affichage en mosaïque** (☰ Liste / ▦ Mosaïque).
- Jauge de l'espace disque réel, mise à jour chaque minute, avec la place que libérerait ta sélection.

**Suggestions, jamais d'automatisme**
- Pour chaque contenu, un badge **« À supprimer ? »** avec un score et **ses raisons**. Un clic ouvre le détail : raisons de supprimer, raisons de garder, état de chaque torrent.
- **Seed minimum par tracker** (Hit & Run) : un contenu dont le seed n'est pas terminé n'est jamais suggéré.
- Détection des **doublons** et des **torrents d'anciennes versions** qui prennent de la place en double.
- **Disponibilité en streaming** (Netflix, Disney+, Prime Video, Canal+…) pour chaque contenu, y compris les fichiers hors gestion. Un contenu disponible sur **un de tes abonnements** est davantage suggéré.
- « Ne plus me le suggérer » pour écarter un contenu que tu veux garder.

**Nettoyage**
- Suppression propre : torrent + données (Transmission), puis série/film + fichiers (Sonarr/Radarr), sans retéléchargement.
- **Épisode par épisode** ou par saison, avec le calcul de la place réellement libérée (packs de saison pris en compte).
- **Fichiers hors gestion** : explorateur WebDAV qui liste tout ce que ni Transmission ni Sonarr/Radarr ne connaissent, avec le statut Jellyfin quand il est connu.
- **Ne plus suivre** une série ou un film, pour stopper l'afflux sans rien supprimer.

**Optimisation (réencodage)**
- Réencode en **H.265 ou AV1** sur ton PC : la seedbox n'a pas besoin d'accès SSH.
- 7 profils au choix (CPU, GPU NVIDIA / AMD / Intel, AV1), avec **estimation du gain et du temps**, affinée par les vitesses mesurées sur ta machine.
- Options **4K → 1080p** (énorme gain sur les remux 4K) et **HDR10 conservé**. Le Dolby Vision n'est jamais réencodé.
- **Plage horaire** : par exemple, n'encoder que la nuit.
- Vérifications avant de remplacer quoi que ce soit ; file d'attente persistante.

**Confort**
- Écran de réglages intégré : tests de connexion, détection automatique des chemins WebDAV, seuils des suggestions, règles de seed par tracker.
- Mode **Simulation** par défaut, mode **démo** avec des données fictives, raccourci Windows, tests automatisés.
- Aucune dépendance npm : Node.js suffit.

## Prérequis

**Sur la seedbox** (seul Transmission est indispensable, le reste ajoute des fonctions) :

| Service | Sert à | Obligatoire ? |
|---|---|---|
| Transmission | lister / supprimer les torrents, ratio, seed, espace disque | **Oui** |
| Sonarr / Radarr | regrouper par série/film, supprimer sans retéléchargement, ne plus suivre | Recommandé |
| Jellyfin | savoir ce que tu as regardé, codecs et durées | Recommandé |
| WebDAV | fichiers hors gestion et optimisation | Recommandé |
| Clé TMDB (gratuite) | savoir si un contenu est sur Netflix, Disney+… | Facultatif |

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

Ferme et rouvre le terminal après l'installation de Node.js. ffmpeg installé via winget est détecté automatiquement. `npm start` ouvre l'app dans ton navigateur.

**Raccourci sur le bureau** (facultatif) :

```powershell
npm run raccourci
```
Pour qu'elle se lance aussi au démarrage de Windows : `npm run raccourci -- -Demarrage`. Pour retirer les raccourcis : `npm run raccourci -- -Supprimer`.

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

1. Lance `npm start` : l'app s'ouvre sur **http://localhost:8787**.
2. L'écran **Réglages** s'ouvre automatiquement. Remplis chaque bloc et clique sur **Tester** pour vérifier.
3. Clique sur **Enregistrer**. La liste se charge.

![Réglages](docs/reglages.png)

### Où trouver chaque information

| Champ | Où le trouver (exemple seedbox.fr) |
|---|---|
| Transmission | Espace client → **Connexions → Remote (Transmission)**. L'adresse de l'interface web (`…/transmission/web/`) fonctionne aussi. |
| Sonarr / Radarr | Adresse : Espace client → **URL d'accès**. Clé API : dans Sonarr ou Radarr → *Settings → General → Security → API Key*. |
| Jellyfin | Clé : *Tableau de bord → Clés API → +*. Crée une clé dédiée (ex. « Seedbox Manager ») plutôt que de réutiliser une clé existante. Renseigne **ton** nom d'utilisateur, pour que ce soit ton historique de visionnage qui compte. |
| WebDAV | Espace client → **Connexions → WebDAV**. Sur seedbox.fr, c'est souvent `https://<serveur>.seedbox.fr/remote.php/dav/files/<identifiant>`. |
| Streaming (TMDB) | Crée un compte gratuit sur [themoviedb.org](https://www.themoviedb.org/signup), puis *Paramètres → API* : copie le **jeton d'accès en lecture** (ou la clé API). Indique ensuite ton pays et tes abonnements. |

### La correspondance des chemins (WebDAV)

Sonarr, Radarr et Transmission voient les fichiers sous un chemin, par exemple `/downloads/complete/SERIES`. WebDAV les montre souvent ailleurs, par exemple `/Seedbox/SERIES`. Clique sur **Détecter automatiquement** dans le bloc WebDAV : l'app trouve la correspondance (par exemple `/downloads/complete → /Seedbox`). Pense ensuite à **Enregistrer**.

### Seed minimum et suggestions

- **Seed minimum par tracker** : indique la durée de seed (ou le ratio) que tes trackers exigent. Les trackers rencontrés sont proposés en un clic. Une règle par défaut s'applique aux autres.
- **Suggestions** : seuils en jours (jamais regardé, regardé en entier, abandonné, torrent inactif), seuil « gros volume » et score minimum pour suggérer.

### Le fichier `config.json`

Les réglages sont enregistrés dans `config.json`, à la racine du projet. Ce fichier contient tes mots de passe : il est **exclu de git** et ne doit jamais être partagé.

## Utilisation

### Simulation ou Réel

Le sélecteur en haut à droite choisit le mode :

- **Simulation** (par défaut) : les suppressions sont seulement affichées, et les encodages déposés en local dans `<dossier de travail>/apercu` pour que tu juges la qualité. **Rien n'est modifié sur la seedbox.**
- **Réel** : les actions sont appliquées. Passer en Réel demande une confirmation.

### Les suggestions de suppression

La colonne **Suggestion** donne pour chaque contenu un badge cliquable :

| Badge | Signification |
|---|---|
| **À supprimer ? · N raisons** | Score atteint, seed terminé : bon candidat. |
| **Plus tard · seed N j** | Serait un bon candidat, mais le seed minimum de son tracker n'est pas atteint. |
| **À garder** | Des raisons de garder (en cours de visionnage, rapporte encore du ratio…). |
| **N indices / Pourquoi ?** | Quelques raisons, mais pas assez pour suggérer. |
| **ignoré** | Tu as choisi de ne plus le voir dans les suggestions. |

Un clic ouvre la fenêtre **Pourquoi ?**, avec les raisons de supprimer et leur poids (●●), les raisons de garder, et le détail de chaque torrent : ratio, seed, règle du tracker, dernière activité. Deux boutons : **Ajouter à la sélection** et **Ne plus me le suggérer**.

Raisons prises en compte :

| Raison | Points |
|---|---|
| Jamais regardé depuis N jours | ●● |
| Regardé en entier il y a N jours | ●● |
| Torrent d'une autre version (place en double) | ●● |
| Doublon possible (même film ailleurs) | ●● |
| Disponible sur un de tes abonnements (Netflix…) | ●● |
| Disponible en streaming ailleurs / gratuit | ● |
| Commencé puis abandonné | ● |
| Torrent inactif depuis N jours (ne rapporte plus de ratio) | ● |
| Plus aucun torrent (ne rapporte rien au ratio) | ● |
| Hors bibliothèque (ni Sonarr/Radarr ni Jellyfin) | ● |
| Gros volume (dont 4K) | ● |
| Plus suivi et jamais regardé | ● |

Pour voir les meilleurs candidats d'abord, clique sur **« N suggestions »** dans l'en-tête : la liste est filtrée et triée par score.

### Liste ou mosaïque, avec les affiches

Le sélecteur **☰ Liste / ▦ Mosaïque** change l'affichage, et la case **Affiches** montre ou masque les images. L'app retient ton choix.

- **Liste** : une miniature devant chaque titre, utile pour reconnaître un contenu au nom de fichier obscur.
- **Mosaïque** : une carte par contenu, avec l'affiche, la taille, le visionnage, la suggestion et les plateformes. Un clic sélectionne la carte. Le bouton **Épisodes** repasse en liste avec la série dépliée.
- Les affiches viennent de ton **Jellyfin**, sinon de **TMDB** (si une clé est renseignée), sinon de Sonarr/Radarr. Elles passent par l'app et sont gardées en cache dans `posters/` : tes clés ne sont jamais exposées au navigateur, et chaque image n'est téléchargée qu'une fois (~15 Ko).
- L'onglet *Fichiers hors gestion* affiche aussi l'affiche des éléments reconnus.

### Disponibilité en streaming

Avec une clé TMDB (voir les Réglages), chaque contenu affiche les plateformes où il est **inclus dans un abonnement** dans ton pays : Netflix, Disney+, Prime Video, Canal+, Max… Les plateformes gratuites avec publicité apparaissent en italique. Tes abonnements sont marqués d'une ★.

- La correspondance passe par l'identifiant TMDB connu de Sonarr, Radarr ou Jellyfin. Pour les torrents isolés et les fichiers hors gestion, l'app cherche par titre et par année.
- **Disponible sur un de tes abonnements** ajoute 2 points à la suggestion, et 1 point si c'est disponible ailleurs. Une série que tu regardes en ce moment n'est jamais poussée à la suppression pour cette seule raison.
- Filtres avancés : *Sur un de mes abonnements*, *Disponible en streaming*, *Pas en streaming*, ou une plateforme précise.
- Les résultats sont gardés en cache 7 jours (`streaming-cache.json`). Les titres de tes contenus sont envoyés à TMDB pour la recherche.

> Données de diffusion fournies par [JustWatch](https://www.justwatch.com) via TMDB. Cette app utilise l'API TMDB, sans être approuvée ni certifiée par TMDB.

### Filtres et tris

Au-delà de la recherche, du visionnage et des cases *Suggestions* / *Optimisables* :

- **Tri** : taille, score de suggestion, inactivité du torrent, dernier visionnage (le plus ancien d'abord), taille par épisode, place en double, seed restant, ratio, ancienneté, titre. Les en-têtes du tableau sont aussi cliquables.
- **Filtres avancés** : taille minimum, inactif depuis N jours, seed (terminé / en cours / sans torrent), suivi Sonarr/Radarr, codec, résolution (4K / 1080p / ≤720p), tracker, streaming et plateforme, doublons, HDR, suggestions ignorées.

### Vue par série et épisodes

Pour une série gérée par Sonarr, la flèche **▸** déplie le détail **saison par saison**. Pour chaque épisode : taille, codec / qualité, visionnage et date, torrent d'origine (*torrent seul* ou *pack*), avec un repère quand l'épisode existe dans plusieurs torrents.

Tu peux cocher des épisodes un par un, une saison entière, ou utiliser *les vus / tout / rien*. L'app indique **ce que ta sélection libère vraiment**.

> **Pourquoi « libère 0 » ?** Avec les hardlinks, un épisode qui vient d'un **pack de saison** partage ses octets avec le pack. Tant que le pack seede, le supprimer de la bibliothèque ne libère rien. La place revient quand **tous** les épisodes du pack sont supprimés : l'app retire alors le pack automatiquement.

Le détail liste aussi les **torrents sans épisode dans la bibliothèque** (import raté, épisode supprimé à la main), que tu peux supprimer.

### Fichiers hors gestion

![Fichiers hors gestion](docs/fichiers.png)

L'onglet **Fichiers hors gestion** lit la seedbox via WebDAV. Il liste tout ce que **ni Transmission ni Sonarr/Radarr ne connaissent** : séries importées à la main, collections, anciens imports, restes de torrents supprimés… Pour chaque élément : sa taille et, si Jellyfin le connaît, combien d'épisodes ont été vus.

- **Tout ce qui n'est pas géré** : la liste complète, du plus gros au plus petit.
- **Parcourir les dossiers** : navigation dossier par dossier, avec le statut de chaque élément (*géré*, *dossier mixte*, *non géré*).

Seuls les éléments **non gérés** peuvent être supprimés ici. Ce qui est géré se supprime depuis la liste principale, pour que Transmission et Sonarr/Radarr restent cohérents. Les dossiers racine (téléchargements, bibliothèques) sont protégés.

> En mode *Parcourir*, les tailles viennent du serveur WebDAV : un fichier en hardlink est compté dans chaque dossier où il apparaît (ex. `FILMS` et `radarr`).

### Supprimer

Sélectionne des contenus (et/ou des épisodes), puis clique sur **Supprimer…**. Tu peux choisir de supprimer :
- les torrents **et leurs données** dans Transmission ;
- la série ou le film dans Sonarr/Radarr, **avec ses fichiers** et une exclusion d'import ;
- ou **seulement les torrents en double** (anciennes versions), pour garder le film.

Si le seed minimum d'un torrent n'est pas atteint, la fenêtre de confirmation te prévient.

> ⚠️ Si la corbeille de Sonarr/Radarr est désactivée (*Settings → Media Management → Recycling Bin*), la suppression est **définitive**.

### Ne plus suivre

Le bouton **Ne plus suivre** de la barre d'actions désactive le suivi dans Sonarr/Radarr : plus de nouveaux épisodes pour ces séries, plus de recherche pour ces films. **Rien n'est supprimé.** C'est idéal pour les séries récupérées « pour le ratio » que tu ne regarderas pas. Les contenus concernés portent l'étiquette *non suivi*, et le bouton devient **Reprendre le suivi**.

### Optimiser

Sélectionne des séries ou films entiers, puis clique sur **Optimiser…**. Choisis un profil : chacun affiche le **gain** et la **durée** estimés pour ta sélection. Deux options :

- **Réduire la 4K en 1080p** : souvent −80 % sur un remux 4K, au prix de la définition.
- **Inclure les fichiers HDR10** : les couleurs HDR10 sont conservées. Le Dolby Vision n'est jamais réencodé.

Les tâches s'ajoutent à la file **Encodage**, en haut de la page. Si une plage horaire est réglée, elles attendent son ouverture.

**Contenus protégés 🔒.** Optimiser **retire le torrent de Transmission**, car un fichier réencodé ne peut plus être seedé. Par défaut, l'app n'optimise donc pas un contenu :
- dont le **seed minimum** de son tracker n'est pas atteint (risque de Hit & Run) ;
- qui **rapporte encore du ratio** : il a envoyé au moins 1 Go (réglable) ces 7 derniers jours.

**Forcer quand même** : dans la fenêtre *Optimiser*, chaque contenu protégé a sa propre case, et *Tout forcer* les coche toutes. Seuls les contenus cochés sont optimisés. Depuis la fenêtre *Pourquoi ?* d'un contenu protégé, le bouton **Optimiser quand même…** ouvre directement la fenêtre avec ce contenu coché. Chaque optimisation forcée est notée dans `deletions.log`.

Transmission ne garde pas cet historique : l'app relève donc à chaque chargement (au plus une fois par heure) la quantité envoyée par chaque torrent, dans `upload-history.json`. Pendant les premiers jours, elle se base sur la moyenne envoyée par semaine depuis le début du seed. Ces contenus affichent un 🔒 devant leur gain, et le filtre *Optimisables* ne les montre pas. La colonne *Ratio · Seed* indique aussi ce qui a été envoyé récemment (« ↑ 3,2 Go / 7 j »), avec un tri *Envoyé sur 7 jours*.

Avant d'optimiser en masse : en **Simulation**, optimise un ou deux épisodes et vérifie la qualité dans `apercu`. Ensuite, en **Réel**, commence par un seul contenu et vérifie qu'il se lit bien sur tes appareils Jellyfin.

## Les profils d'encodage

| Profil | Encodeur | Gain typique | Vitesse* | Pour qui ? |
|---|---|---|---|---|
| **Équilibré** (par défaut) | x265 (CPU) | ~50 % | ~2,5× | Le bon choix dans 90 % des cas : différence invisible. |
| Qualité maximale | x265 lent | ~40 % | ~1,2× | Films et séries à garder longtemps. |
| Compact | x265 | ~60 % | ~2,8× | Séries « à regarder une fois ». Légère perte sur grand écran. |
| Rapide (GPU NVIDIA) | NVENC | ~40 % | ~6-10× | Gros volume à traiter vite. Fichiers plus gros qu'en x265. |
| Rapide (GPU AMD) | AMF | ~35 % | ~8× | Idem, avec une carte AMD (ou la puce graphique d'un Ryzen). |
| Rapide (GPU Intel) | Quick Sync | ~40 % | ~8× | Idem, avec un processeur Intel. |
| AV1 (expert) | SVT-AV1 | ~60 % | ~1,8× | Seulement si **tous** tes appareils lisent l'AV1. |

\* *En multiple du temps réel, pour du 1080p sur un PC récent. Seuls les profils réellement utilisables sur ton PC sont proposés : chaque encodeur GPU est testé au démarrage. Après quelques fichiers, l'app affiche **les vitesses et gains mesurés chez toi**.*

Le temps total inclut aussi les **transferts réseau** : chaque fichier est téléchargé puis renvoyé.

## Comment fonctionne l'optimisation

Pour chaque fichier concerné (codec ancien, ou 4K si l'option est cochée) :

1. **Téléchargement** depuis la seedbox (WebDAV), dans le dossier de travail.
2. **Analyse** : les fichiers déjà en H.265/AV1 sont ignorés (sauf réduction 4K), ainsi que le Dolby Vision et le HDR sans l'option.
3. **Réencodage** avec ffmpeg, en priorité basse. Audio, sous-titres et polices sont copiés sans perte.
4. **Vérifications** : la durée doit être identique et le gain d'au moins 20 % (réglable). Sinon, l'original est conservé.
5. **Envoi** sous un nom temporaire, puis contrôle de la taille reçue.
6. **Remplacement** de l'original. Dans le nom, `x264` devient `x265`.

Une fois un contenu terminé, son torrent est **retiré de Transmission** (un fichier réencodé ne peut plus être seedé), les copies du dossier de téléchargement sont supprimées, puis Sonarr/Radarr et Jellyfin refont un scan.

## Sécurité et vie privée

- **Rien n'est jamais supprimé sans ta confirmation explicite.** Les suggestions ne sont que des propositions.
- L'app tourne **uniquement sur ton PC** et n'écoute que sur `127.0.0.1` : elle n'est pas accessible depuis le réseau.
- Elle ne contacte que **tes** services, aux adresses que tu as saisies, plus l'API TMDB si tu as renseigné une clé (pour le streaming).
- Les mots de passe et clés API restent dans `config.json` et **ne sont jamais renvoyés au navigateur**.
- `config.json`, la file d'encodage, tes préférences et les journaux sont exclus de git.
- Toutes les actions sont journalisées dans `deletions.log` : suppressions, encodages, suivi, changements de mode.

## Dépannage

| Problème | Solution |
|---|---|
| `npm` n'est pas reconnu | Ferme et rouvre le terminal après avoir installé Node.js. |
| « Le port 8787 est déjà utilisé » | L'app tourne déjà (regarde ta barre des tâches), ou change le port dans Réglages → Général. Tu peux aussi lancer `node server.js --port=8790`. |
| L'espace affiché diffère du site de la seedbox | L'app compte en unités binaires (1 To = 1024 Go), comme Windows et seedbox.fr. La jauge se met à jour chaque minute ; *Actualiser* recharge tout. |
| Test Transmission : « identifiants refusés » | Utilise les identifiants de *Remote (Transmission)*, pas ceux de ton compte seedbox. |
| Test : « connexion refusée » / « serveur introuvable » | Vérifie l'adresse et le port dans *URL d'accès* de ton espace seedbox. |
| Beaucoup de contenus « Inconnu de Jellyfin » | Renseigne l'utilisateur Jellyfin, et vérifie que la bibliothèque Jellyfin couvre ces dossiers. |
| L'onglet Fichiers affiche une erreur | Configure WebDAV dans les Réglages et lance **Détecter automatiquement**. |
| Streaming : « clé API refusée » | Recopie le jeton d'accès en lecture TMDB (long, commence par `eyJ`) ou la clé API (32 caractères). |
| Streaming : rien ne s'affiche | Vérifie le pays dans les Réglages. La recherche se fait en arrière-plan juste après le chargement ; un titre absent de TMDB n'affiche aucune plateforme. |
| « ffmpeg introuvable » | Installe ffmpeg (voir [Installation](#installation)) puis relance l'app. |
| Un fichier optimisé ne se lit pas sur un appareil | L'appareil ne gère pas le HEVC (ou l'AV1). Jellyfin transcode alors sur la seedbox. |

## Pour aller plus loin

### Essayer sans seedbox

```bash
npm run demo
```

Données fictives : rien n'est contacté. L'encodage fonctionne réellement sur des clips de test générés localement, si ffmpeg est installé.

### Tests

```bash
npm test
```

Ils couvrent la logique sensible : règles de seed, suggestions, calcul de la place libérée (packs et hardlinks), protections de l'explorateur, correspondance des chemins, plage horaire et réglages.

### Fichiers créés par l'app

| Fichier | Contenu |
|---|---|
| `config.json` | Tes réglages (**secret**) |
| `prefs.json` | Les contenus que tu as choisi de ne plus voir dans les suggestions |
| `queue.json` | La file d'encodage |
| `stats.json` | Vitesses et gains mesurés, pour les estimations |
| `streaming-cache.json` | Plateformes de streaming déjà trouvées (7 jours) |
| `upload-history.json` | Relevés d'envoi des torrents (35 jours), pour savoir lesquels rapportent encore |
| `posters/` | Affiches en cache |
| `deletions.log` | Journal de toutes les actions |
| `<dossier de travail>/apercu/` | Résultats des encodages en mode Simulation |

### Structure du projet

```
server.js            serveur HTTP local + API
lib/clients.js       Transmission, Sonarr/Radarr, Jellyfin
lib/library.js       croisement des données, suppressions
lib/suggest.js       suggestions (raisons, seed par tracker, doublons)
lib/episodes.js      détail par épisode, suppression épisode par épisode
lib/files.js         explorateur des fichiers hors gestion
lib/streaming.js     disponibilité en streaming (TMDB / JustWatch)
lib/posters.js       affiches (Jellyfin / TMDB), cache local
lib/uploads.js       historique d'envoi des torrents (ratio récent)
lib/optimizer.js     file d'encodage, plage horaire
lib/ffmpeg.js        détection des encodeurs, analyse, réencodage (4K, HDR10)
lib/presets.js       profils d'encodage (modifiables)
lib/webdav.js        client WebDAV
lib/settings.js      réglages, tests de connexion, détection des chemins
lib/mock.js          données de démo
public/              interface (HTML / CSS / JS, sans framework)
scripts/             raccourci Windows
test/                tests automatisés (node --test)
```

### Limites connues

- Client torrent pris en charge : **Transmission** uniquement pour l'instant.
- La détection des « torrents d'une autre version » se fait sur la taille des fichiers. Elle est fiable pour les films ; pour les séries, utilise le détail par épisode.
- Le réencodage d'un fichier en cours de lecture dans Jellyfin peut couper la lecture à la fin de l'envoi.

## Licence

[MIT](LICENSE) : libre d'utilisation et de modification.
