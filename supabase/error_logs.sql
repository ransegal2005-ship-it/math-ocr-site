-- supabase/error_logs.sql
-- טבלת התקלות של המחשבון הגרפי: קריסות קוד, זיהוי שנכשל, ונוסחה שהמשתמש תיקן ידנית.
-- מריצים פעם אחת: Supabase → SQL Editor → New query → מדביקים את כל הקובץ → Run.
-- אחר כך, בשאילתה נפרדת, שורה אחת עם המייל שלך (ראו בסוף הקובץ).
--
-- Who may do what:
--   anon (the public site, with the anon key)  -> INSERT only. It cannot read, change or delete anything.
--   the admin (signed in, email listed in error_log_admins) -> read, mark as handled, delete, insert a test row.
-- The service_role key is never used by the site or the admin page.
-- Safe to run again: every statement is idempotent.

-- ---------- the table ----------
create table if not exists public.error_logs (
  id             bigint generated always as identity primary key,
  created_at     timestamptz not null default now(),
  type           text not null check (type in ('crash', 'ocr_fail', 'ocr_corrected')),
  -- where it happened: image (open/crop), engine (model download/load), preprocess (photo cleaning),
  -- ocr (the model), parse (LaTeX -> expression), plot (drawing the graph), app (anything else)
  stage          text check (stage in ('image', 'engine', 'preprocess', 'ocr', 'parse', 'plot', 'app')),
  message_he     text not null check (char_length(message_he) between 1 and 500),
  raw_message    text check (char_length(raw_message) <= 2000),
  stack          text check (char_length(stack) <= 4000),
  file           text check (char_length(file) <= 300),
  line           integer check (line >= 0),
  col            integer check (col >= 0),
  function_name  text check (char_length(function_name) <= 200),
  recognized_text text check (char_length(recognized_text) <= 500),   -- what the recognizer gave
  corrected_text text check (char_length(corrected_text) <= 500),     -- what the user plotted instead
  latex          text check (char_length(latex) <= 1000),             -- the model's raw LaTeX
  engine         text check (char_length(engine) <= 80),
  app_version    text check (char_length(app_version) <= 40),
  session_id     text check (char_length(session_id) <= 40),          -- random per visit, groups one visit's rows
  user_agent     text check (char_length(user_agent) <= 400),
  page_url       text check (char_length(page_url) <= 500),
  is_test        boolean not null default false,
  resolved       boolean not null default false
);

create index if not exists error_logs_created_at_idx on public.error_logs (created_at desc);

-- ---------- who is the admin ----------
-- Only emails listed here can read the table. Nobody can read this list through the API.
create table if not exists public.error_log_admins (
  email text primary key
);
alter table public.error_log_admins enable row level security;
revoke all on public.error_log_admins from anon, authenticated;

create or replace function public.is_error_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.error_log_admins a
    where lower(a.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;
revoke all on function public.is_error_admin() from public;
grant execute on function public.is_error_admin() to anon, authenticated;

-- ---------- permissions (Row Level Security) ----------
alter table public.error_logs enable row level security;

revoke all on public.error_logs from anon, authenticated;
grant insert on public.error_logs to anon, authenticated;
grant select, update (resolved), delete on public.error_logs to authenticated;

drop policy if exists "site can insert" on public.error_logs;
create policy "site can insert" on public.error_logs
  for insert to anon, authenticated
  with check (resolved = false and created_at > now() - interval '2 minutes' and created_at < now() + interval '2 minutes');

drop policy if exists "admin can read" on public.error_logs;
create policy "admin can read" on public.error_logs
  for select to authenticated
  using (public.is_error_admin());

drop policy if exists "admin can mark handled" on public.error_logs;
create policy "admin can mark handled" on public.error_logs
  for update to authenticated
  using (public.is_error_admin())
  with check (public.is_error_admin());

drop policy if exists "admin can delete" on public.error_logs;
create policy "admin can delete" on public.error_logs
  for delete to authenticated
  using (public.is_error_admin());

-- ---------- protection against flooding, and old rows ----------
-- The anon key is public, so anyone could send rows. Cap: 120 rows a minute for the whole site.
-- Rows older than 90 days are removed now and then.
create or replace function public.error_logs_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- the time is the server's, never the sender's: a back-dated row would not count toward the cap below
  new.created_at := now();
  new.resolved := false;
  if (select count(*) from public.error_logs where created_at > now() - interval '1 minute') >= 120 then
    return null;                                    -- silently dropped
  end if;
  if random() < 0.01 then
    delete from public.error_logs where created_at < now() - interval '90 days';
  end if;
  return new;
end;
$$;

drop trigger if exists error_logs_guard on public.error_logs;
create trigger error_logs_guard
  before insert on public.error_logs
  for each row execute function public.error_logs_guard();

-- ---------- Realtime: new rows reach the admin page at once ----------
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'error_logs'
  ) then
    alter publication supabase_realtime add table public.error_logs;
  end if;
end;
$$;

-- ---------- last step (a separate query, once): your email ----------
-- The same email as the admin user you created in Authentication → Users.
--   insert into public.error_log_admins (email) values ('your-email@example.com') on conflict do nothing;
