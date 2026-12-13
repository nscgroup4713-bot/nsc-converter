# NSC Converter

Application web publique de téléchargement multimédia autorisé et de conversion vidéo → MP3.
Stack : **FastAPI · yt-dlp · FFmpeg · Supabase · Docker · Render**.

## Fonctionnalités

- **Module A — Téléchargement vidéo** via `yt-dlp` (qualités best/1080/720/480/audio, pas de playlist, taille max 1 Go).
- **Module B — Conversion vidéo → MP3** via `ffmpeg` (MP4, MKV, AVI, MOV, WEBM, 500 Mo max, qualité réglable, progression réelle).
- **Espace administrateur** protégé par mot de passe : statistiques, historique, recherche, filtre par état et par type.
- **Sécurité** : rate limiting, anti-SSRF (validation DNS + redirections), cookies httpOnly, secret de session obligatoire, limites de concurrence, nettoyage périodique.
- **Stockage** : Supabase Storage si configuré, sinon disque local (temporaire).

## Arborescence
