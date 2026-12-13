# NSC Converter

Application web publique de téléchargement multimédia autorisé et de conversion vidéo → MP3.
Stack : **FastAPI · yt-dlp · FFmpeg · Deno · Supabase · Docker · Render**.

*Téléchargez. Convertissez. Profitez.*

## Fonctionnalités

- **Téléchargement vidéo** (yt-dlp) : aperçu automatique du lien (titre, miniature, durée), qualités best / 1080 / 720 / 480, **audio MP3 direct** ou audio d'origine, pas de playlist, 1 Go max.
- **Conversion vidéo → MP3** (FFmpeg) : MP4, MKV, AVI, MOV, WEBM, 500 Mo max, glisser-déposer, progression réelle.
- **Administration** : statistiques, historique avec messages d'erreur, filtres, état du serveur (version yt-dlp, moteur JavaScript, cookies).
- **Sécurité** : rate limiting, anti-SSRF, cookies httpOnly, secret de session obligatoire, nettoyage périodique.
- **Interface** aux couleurs du brand kit (bleu nuit, bleu tech, rouge vidéo, orange accent), responsive et accessible.

## Pourquoi « This video is not available » ?

YouTube change régulièrement son fonctionnement. Il faut :

1. un **yt-dlp récent** (non figé dans `requirements.txt` + mise à jour automatique au démarrage) ;
2. un **moteur JavaScript** (Deno, installé dans le `Dockerfile`) avec le composant `yt-dlp-ejs` ;
3. parfois des **cookies** : les serveurs hébergés (Render, etc.) ont des IP « datacenter » que YouTube bloque souvent.
   Exportez les cookies d'un compte YouTube **secondaire** au format Netscape (extension « Get cookies.txt LOCALLY »),
   encodez-les (`base64 -w0 cookies.txt`) et placez le résultat dans la variable Render `YT_COOKIES_B64`.
   Alternative : `YTDLP_PROXY` (proxy résidentiel).

La page `/admin` affiche la version de yt-dlp et la présence du moteur JavaScript. Si YouTube échoue encore,
faites **Manual Deploy → Clear build cache & deploy** sur Render pour réinstaller la dernière version.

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
