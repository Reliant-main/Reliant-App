-- Executive > Rico · Notes: owner to-do list (applied 2026-12-07)
create table if not exists public.exec_todos (
  id bigint generated always as identity primary key,
  list_owner text not null default 'Rico',
  title text not null check (length(trim(title)) between 1 and 300),
  details text,
  section text,
  priority smallint not null default 2 check (priority between 1 and 3),  -- 1 high, 2 normal, 3 low
  due_date date,
  pinned boolean not null default false,
  sort integer not null default 0,
  done_at timestamptz,
  added_by text,
  done_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists exec_todos_open on public.exec_todos (list_owner, done_at, priority, due_date);
alter table public.exec_todos enable row level security;
create policy owners_all on public.exec_todos for all using (is_owner()) with check (is_owner());
create or replace function public.exec_todos_touch() returns trigger language plpgsql set search_path = public as $$
begin new.updated_at := now(); return new; end $$;
create trigger exec_todos_touch before update on public.exec_todos for each row execute function public.exec_todos_touch();
grant select, insert, update, delete on public.exec_todos to authenticated;
revoke all on public.exec_todos from anon;
alter publication supabase_realtime add table public.exec_todos;
