-- Snapshot durável do banco da automação (conexões, tokens criptografados e agendamentos).
-- Rode uma vez no SQL Editor do Supabase (ou em qualquer Postgres exposto via PostgREST).
--
-- A aplicação grava aqui o arquivo SQLite em base64 e o restaura automaticamente
-- quando o contêiner é recriado (nova publicação do AppJet, restart, etc.).
-- O acesso é feito apenas com a service role key, que fica no servidor.

create table if not exists public.app_snapshots (
  id          text primary key,
  payload     text not null,
  version     bigint not null default 1,
  origem      text,
  updated_at  timestamptz not null default now()
);

-- Nenhum acesso anônimo: RLS ligado e sem policies públicas.
-- A service role key ignora RLS e é usada somente pelo backend.
alter table public.app_snapshots enable row level security;

revoke all on public.app_snapshots from anon, authenticated;
grant all on public.app_snapshots to service_role;
