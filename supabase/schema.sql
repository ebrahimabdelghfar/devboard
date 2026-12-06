-- Devboard database schema for Supabase.
-- Run once in the Supabase dashboard: SQL Editor > New query > paste this file > Run.
-- Safe to re-run: it drops and recreates policies and functions, never data tables.
--
-- Permission model
--   Admin (only you)        : creates projects, adds/removes members, picks team leaders,
--                             decides who may manage sprints. Set with one SQL line (see README).
--   Team leader (per project): manages sprints, deletes any work item in the project.
--   Member (per project)    : creates, edits and moves work items. May manage sprints only
--                             if the admin ticked "can manage sprints" for them.
-- Every rule below is enforced by Postgres row-level security, so the browser cannot bypass it.

-- ---------------------------------------------------------------- tables

create table if not exists public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  email        text not null unique,
  display_name text not null default '',
  is_admin     boolean not null default false,
  created_at   timestamptz not null default now()
);

create table if not exists public.projects (
  id          uuid primary key default gen_random_uuid(),
  key         text not null unique check (key ~ '^[A-Z][A-Z0-9]{1,9}$'),
  name        text not null check (length(name) between 1 and 80),
  description text not null default '',
  created_at  timestamptz not null default now()
);

create table if not exists public.project_members (
  project_id         uuid not null references public.projects (id) on delete cascade,
  user_id            uuid not null references public.profiles (id) on delete cascade,
  role               text not null default 'member' check (role in ('leader', 'member')),
  can_manage_sprints boolean not null default false,
  added_at           timestamptz not null default now(),
  primary key (project_id, user_id)
);

create table if not exists public.sprints (
  id         uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  name       text not null check (length(name) between 1 and 80),
  goal       text not null default '',
  start_date date not null,
  end_date   date not null,
  state      text not null default 'planned' check (state in ('planned', 'active', 'closed')),
  created_at timestamptz not null default now(),
  check (end_date >= start_date),
  unique (id, project_id)
);

create table if not exists public.work_items (
  id          bigint generated always as identity primary key,
  project_id  uuid not null references public.projects (id) on delete cascade,
  sprint_id   uuid,
  type        text not null default 'story' check (type in ('story', 'task', 'bug')),
  title       text not null check (length(title) between 1 and 200),
  description text not null default '',
  state       text not null default 'new' check (state in ('new', 'active', 'review', 'done')),
  points      smallint check (points between 0 and 100),
  assignee_id uuid references public.profiles (id) on delete set null,
  position    double precision not null default 0,
  created_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  done_at     timestamptz,
  done_by     uuid references public.profiles (id) on delete set null,
  -- a work item's sprint must belong to the same project; null sprint = backlog
  foreign key (sprint_id, project_id) references public.sprints (id, project_id) on delete set null (sprint_id)
);

-- Tags (added after the first release; safe on an existing database).
alter table public.work_items add column if not exists tags text[] not null default '{}'
  check (cardinality(tags) <= 10 and length(array_to_string(tags, ',')) <= 400);

create index if not exists work_items_board on public.work_items (project_id, sprint_id, state, position);
create index if not exists members_by_user on public.project_members (user_id);

-- Only one active sprint per project.
create unique index if not exists one_active_sprint on public.sprints (project_id) where state = 'active';

-- ---------------------------------------------------------------- helper functions
-- security definer so policies can read membership without recursing into RLS.

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_admin from profiles where id = auth.uid()), false);
$$;

create or replace function public.is_member(p uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from project_members where project_id = p and user_id = auth.uid());
$$;

create or replace function public.is_leader(p uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from project_members where project_id = p and user_id = auth.uid() and role = 'leader');
$$;

create or replace function public.can_manage_sprints(p uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or exists (
    select 1 from project_members
    where project_id = p and user_id = auth.uid() and (role = 'leader' or can_manage_sprints)
  );
$$;

-- ---------------------------------------------------------------- triggers

-- New sign-up gets a profile row.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, display_name)
  values (new.id, new.email, coalesce(nullif(new.raw_user_meta_data ->> 'display_name', ''), split_part(new.email, '@', 1)))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Work items: stamp who/when, record completion, keep assignee inside the project.
create or replace function public.work_item_stamp() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.created_by := coalesce(auth.uid(), new.created_by);
  else
    new.created_by := old.created_by;
    new.project_id := old.project_id;  -- items never move between projects
  end if;
  new.updated_at := now();
  if new.state = 'done' and (tg_op = 'INSERT' or old.state <> 'done') then
    new.done_at := now(); new.done_by := auth.uid();
  elsif new.state <> 'done' then
    new.done_at := null; new.done_by := null;
  else
    new.done_at := old.done_at; new.done_by := old.done_by;
  end if;
  if new.assignee_id is not null and not exists (
    select 1 from project_members where project_id = new.project_id and user_id = new.assignee_id
  ) then
    raise exception 'The assignee is not a member of this project.' using errcode = '23514';
  end if;
  return new;
end $$;

drop trigger if exists work_item_stamp on public.work_items;
create trigger work_item_stamp before insert or update on public.work_items
  for each row execute function public.work_item_stamp();

-- Removing a member unassigns their work in that project.
create or replace function public.member_removed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update public.work_items set assignee_id = null
  where project_id = old.project_id and assignee_id = old.user_id;
  return old;
end $$;

drop trigger if exists member_removed on public.project_members;
create trigger member_removed after delete on public.project_members
  for each row execute function public.member_removed();

-- ---------------------------------------------------------------- privileges

alter table public.profiles        enable row level security;
alter table public.projects        enable row level security;
alter table public.project_members enable row level security;
alter table public.sprints         enable row level security;
alter table public.work_items      enable row level security;

revoke all on public.profiles, public.projects, public.project_members, public.sprints, public.work_items from anon;
revoke update on public.profiles from authenticated;
grant select on public.profiles to authenticated;
grant update (display_name) on public.profiles to authenticated;  -- is_admin can never be set from the app
grant select, insert, update, delete on public.projects, public.project_members, public.sprints, public.work_items to authenticated;

-- ---------------------------------------------------------------- policies

do $$ declare r record; begin
  for r in select policyname, tablename from pg_policies where schemaname = 'public'
    and tablename in ('profiles', 'projects', 'project_members', 'sprints', 'work_items')
  loop execute format('drop policy %I on public.%I', r.policyname, r.tablename); end loop;
end $$;

-- profiles: everyone signed in can see names (to pick assignees); you edit only your own name.
create policy profiles_read   on public.profiles for select to authenticated using (true);
create policy profiles_update on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- projects: members see their projects, the admin sees and manages all.
create policy projects_read  on public.projects for select to authenticated using (public.is_admin() or public.is_member(id));
create policy projects_write on public.projects for all    to authenticated using (public.is_admin()) with check (public.is_admin());

-- members: visible inside the project; only the admin adds, removes, promotes.
create policy members_read  on public.project_members for select to authenticated using (public.is_admin() or public.is_member(project_id));
create policy members_write on public.project_members for all    to authenticated using (public.is_admin()) with check (public.is_admin());

-- sprints: visible to members; leaders, sprint managers and the admin change them.
create policy sprints_read  on public.sprints for select to authenticated using (public.is_admin() or public.is_member(project_id));
create policy sprints_write on public.sprints for all    to authenticated
  using (public.can_manage_sprints(project_id)) with check (public.can_manage_sprints(project_id));

-- work items: members create, edit and move; deletion by the author, a leader or the admin.
create policy items_read   on public.work_items for select to authenticated using (public.is_admin() or public.is_member(project_id));
create policy items_insert on public.work_items for insert to authenticated with check (public.is_admin() or public.is_member(project_id));
create policy items_update on public.work_items for update to authenticated
  using (public.is_admin() or public.is_member(project_id)) with check (public.is_admin() or public.is_member(project_id));
create policy items_delete on public.work_items for delete to authenticated
  using (public.is_admin() or public.is_leader(project_id) or created_by = auth.uid());

-- ---------------------------------------------------------------- live updates

do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'work_items') then
    alter publication supabase_realtime add table public.work_items;
  end if;
end $$;
