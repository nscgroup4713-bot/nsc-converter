# NSC Converter

Application web publique de téléchargement multimédia autorisé et de conversion vidéo → MP3.
Stack : **FastAPI · yt-dlp · FFmpeg · Deno · Supabase · Docker · Render**.

*Téléchargez. Convertissez. Profitez.*

## Fonctionnalités

- **Conversion vidéo vers MP3** (FFmpeg) : MP4, MKV, AVI, MOV, WEBM, 500 Mo max par fichier, **jusqu'à 10 fichiers à la fois**, glisser-déposer, qualité réglable (65 à 245 kb/s), **découpe facultative** début/fin, progression réelle par fichier.
- **Téléchargement depuis un lien** : lien direct vers un fichier vidéo ou audio (téléchargé tel quel ou converti en MP3), ou page vidéo compatible via yt-dlp. Aperçu automatique du lien (nom, taille).
- **Liens directs téléchargés par le navigateur** : quand le site d'origine l'autorise (CORS ou pièce jointe), le navigateur de l'utilisateur télécharge lui-même le fichier, ce qui économise la bande passante du serveur. En cas d'échec, le serveur prend automatiquement le relais. La conversion en MP3 passe toujours par le serveur.
- **Téléchargement direct** : le bouton enregistre le fichier sur l'appareil, sans ouvrir de nouvelle page.
- **Administration** : statistiques, historique avec messages d'erreur, filtres, état du serveur (version yt-dlp, moteur JavaScript, cookies).
- **Sécurité** : rate limiting, anti-SSRF (revérifié à chaque redirection), cookies httpOnly, secret de session obligatoire, nettoyage périodique.
- **Interface** aux couleurs du brand kit, responsive et accessible.

## YouTube : désactivé par défaut

Les liens YouTube affichent un encart d'explication (pourquoi, et quelles alternatives) au lieu de lancer un téléchargement. Pour les réactiver, définissez `YOUTUBE_ENABLED=1` sur Render, de préférence avec `YTDLP_PROXY`.

## Sites vidéo qui bloquent les serveurs

Certaines plateformes refusent les adresses de serveurs hébergés. Les liens directs et la conversion de fichiers ne sont pas concernés. Pour ces plateformes :

YouTube change régulièrement son fonctionnement. Il faut :

1. un **yt-dlp récent** (non figé dans `requirements.txt` + mise à jour automatique au démarrage) ;
2. un **moteur JavaScript** (Deno, installé dans le `Dockerfile`) avec le composant `yt-dlp-ejs` ;
3. parfois des **cookies** : les serveurs hébergés (Render, etc.) ont des IP « datacenter » que YouTube bloque souvent.
   Exportez les cookies d'un compte YouTube **secondaire** au format Netscape (extension « Get cookies.txt LOCALLY »),
   encodez-les (`base64 -w0 cookies.txt`) et placez le résultat dans la variable Render `YT_COOKIES_B64`.
   Alternative : `YTDLP_PROXY` (proxy résidentiel).

La page `/admin` affiche la version de yt-dlp et la présence du moteur JavaScript. Si YouTube échoue encore,
faites **Manual Deploy → Clear build cache & deploy** sur Render pour réinstaller la dernière version.

## Affichage mobile

Les listes (fichiers, traitements, étapes) utilisent des colonnes `minmax(0, 1fr)` : un nom de fichier très long est coupé avec « … » au lieu d'élargir la page. Test de contrôle : aucune largeur de page supérieure à l'écran à 320, 360 et 390 px.

## Déploiement (Render)

1. Poussez le dossier sur GitHub. **Ne publiez jamais le fichier `.env`.**
2. Render → New → Blueprint (utilise `render.yaml`), ou service Docker existant : *Manual Deploy → Clear build cache & deploy*.
3. Variables : voir `.env.example` (`SESSION_SECRET`, `ADMIN_PASSWORD`, `SUPABASE_*`, éventuellement `YT_COOKIES_B64`).
4. Supabase : exécutez `database/schema.sql` puis créez le bucket privé `nsc-converter`.

## Lancer en local

```bash
cp .env.example .env   # puis renseignez SESSION_SECRET et ADMIN_PASSWORD
pip install -r requirements.txt   # + ffmpeg et deno installés sur la machine
uvicorn main:app --reload
pytest tests
```

## Arborescence

```
main.py            API FastAPI
static/            interface (index, admin, style, scripts)
static/brand/      logos et icônes du brand kit
Dockerfile         ffmpeg + deno + dépendances
entrypoint.sh      mise à jour de yt-dlp puis démarrage
database/schema.sql
```
