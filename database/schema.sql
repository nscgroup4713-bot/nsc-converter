-- NSC Converter — à exécuter dans Supabase > SQL Editor.
create extension if not exists pgcrypto;

-- Table principale des traitements
create table if not exists public.conversions (
  id uuid primary key,
  kind text not null check (kind in ('video','mp3')),
  source_name text,
  status text not null check (status in ('queued','processing','completed','failed')),
  progress integer not null default 0 check (progress between 0 and 100),
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  error text,
  filename text,
  file_size bigint,
  storage_path text
);

create index if not exists conversions_created_at_idx on public.conversions (created_at desc);
create index if not exists conversions_status_idx on public.conversions (status);
create index if not exists conversions_kind_idx on public.conversions (kind);

alter table public.conversions enable row level security;
-- Aucune policy publique : accès uniquement via service_role côté backend.

-- Journal d'erreurs
create table if not exists public.error_logs (
  id bigserial primary key,
  job_id uuid,
  kind text,
  message text,
  created_at timestamptz not null default now()
);
create index if not exists error_logs_created_at_idx on public.error_logs (created_at desc);
alter table public.error_logs enable row level security;

-- (Optionnel) Administrateurs en base — non utilisé par défaut car l'auth
-- se fait par mot de passe d'environnement. Table conservée pour extensions.
create table if not exists public.admin_users (
  id uuid primary key default gen_random_uuid(),
  username text unique not null,
  password_hash text not null,
  created_at timestamptz not null default now(),
  last_login_at timestamptz
);
alter table public.admin_users enable row level security;

-- Bucket de stockage privé
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('nsc-converter', 'nsc-converter', false, 1073741824,
        array['audio/mpeg','video/mp4','application/octet-stream'])
on conflict (id) do update set public = false;

-- Purge automatique des anciens fichiers storage (à planifier via pg_cron ou manuel) :
-- delete from storage.objects
-- where bucket_id = 'nsc-converter' and created_at < now() - interval '7 days';