-- Senda · usuarios y administración
-- Pegar entero en Supabase → SQL Editor → New query → Run.
-- Los usuarios que ya existan al ejecutarlo quedan como ADMINISTRADORES.

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  name text default '',
  role text not null default 'user' check (role in ('user', 'admin')),
  approved boolean not null default false,
  created_at timestamptz not null default now(),
  last_seen timestamptz
);
alter table public.profiles enable row level security;

create or replace function public.is_admin() returns boolean
language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin' and approved);
$$;

drop policy if exists "ver mi perfil o admin" on public.profiles;
create policy "ver mi perfil o admin" on public.profiles
  for select using (id = auth.uid() or public.is_admin());

drop policy if exists "solo admin modifica" on public.profiles;
create policy "solo admin modifica" on public.profiles
  for update using (public.is_admin()) with check (public.is_admin());

-- Cada cuenta nueva crea su perfil SIN acceso; solo un administrador lo activa.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, name)
  values (new.id, new.email, coalesce(new.raw_user_meta_data->>'name', ''))
  on conflict (id) do nothing;
  return new;
end; $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Usuarios ya existentes → administradores con acceso
insert into public.profiles (id, email, role, approved)
select id, email, 'admin', true from auth.users
on conflict (id) do update set role = 'admin', approved = true;

-- Registrar la última conexión
create or replace function public.touch() returns void
language sql security definer set search_path = public as $$
  update public.profiles set last_seen = now() where id = auth.uid();
$$;

-- El administrador pone una contraseña nueva a un usuario
create or replace function public.admin_set_password(uid uuid, pw text) returns void
language plpgsql security definer set search_path = public, extensions, auth as $$
begin
  if not public.is_admin() then raise exception 'Solo administradores'; end if;
  if length(pw) < 6 then raise exception 'La contraseña debe tener al menos 6 caracteres'; end if;
  update auth.users set encrypted_password = extensions.crypt(pw, extensions.gen_salt('bf')), updated_at = now()
  where id = uid;
end; $$;

-- El administrador borra un usuario
create or replace function public.admin_delete_user(uid uuid) returns void
language plpgsql security definer set search_path = public, auth as $$
begin
  if not public.is_admin() then raise exception 'Solo administradores'; end if;
  if uid = auth.uid() then raise exception 'No puedes borrar tu propia cuenta'; end if;
  delete from auth.users where id = uid;
end; $$;

revoke execute on function public.admin_set_password(uuid, text) from anon;
revoke execute on function public.admin_delete_user(uuid) from anon;
revoke execute on function public.touch() from anon;

-- El administrador crea un usuario (el registro público está desactivado)
create or replace function public.admin_create_user(p_email text, p_password text, p_name text default '', p_admin boolean default false)
returns uuid language plpgsql security definer set search_path = public, extensions, auth as $$
declare uid uuid := gen_random_uuid();
begin
  if not public.is_admin() then raise exception 'Solo administradores'; end if;
  if length(p_password) < 6 then raise exception 'La contraseña debe tener al menos 6 caracteres'; end if;
  if exists (select 1 from auth.users where lower(email) = lower(p_email)) then raise exception 'Ya existe un usuario con ese correo'; end if;
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
    confirmation_token, email_change, email_change_token_new, recovery_token)
  values ('00000000-0000-0000-0000-000000000000', uid, 'authenticated', 'authenticated', lower(p_email),
    extensions.crypt(p_password, extensions.gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}', jsonb_build_object('name', p_name), now(), now(), '', '', '', '');
  insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
  values (gen_random_uuid(), uid, uid::text,
    jsonb_build_object('sub', uid::text, 'email', lower(p_email), 'email_verified', true), 'email', now(), now(), now());
  update public.profiles set approved = true, name = p_name, role = case when p_admin then 'admin' else 'user' end where id = uid;
  return uid;
end; $$;
revoke execute on function public.admin_create_user(text, text, text, boolean) from anon;
grant execute on function public.admin_create_user(text, text, text, boolean) to authenticated;

-- Permisos para la API (el proyecto no da acceso automático a tablas nuevas)
grant usage on schema public to anon, authenticated;
grant select, update on public.profiles to authenticated;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.touch() to authenticated;
grant execute on function public.admin_set_password(uuid, text) to authenticated;
grant execute on function public.admin_delete_user(uuid) to authenticated;

-- El administrador suspende/reactiva, cambia el rol o el nombre (para la app Android)
create or replace function public.admin_update_user(uid uuid, p_approved boolean default null, p_role text default null, p_name text default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Solo administradores'; end if;
  if uid = auth.uid() and (p_approved = false or p_role = 'user') then raise exception 'No puedes suspenderte ni quitarte el rol de administrador'; end if;
  update public.profiles set approved = coalesce(p_approved, approved), role = coalesce(p_role, role), name = coalesce(p_name, name) where id = uid;
end; $$;
grant execute on function public.admin_update_user(uuid, boolean, text, text) to authenticated;


-- ============================================================================
-- Rutas y recorridos de cada usuario (v1.0.19)
-- Cada usuario ve solo las suyas, en cualquier móvil u ordenador donde entre.
-- Se guardan en formato GPX. Al borrar se marca deleted = true para que los
-- otros dispositivos también la quiten.
create table if not exists public.routes (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null,
  kind text not null default 'route' check (kind in ('route', 'track')),
  name text not null default '',
  gpx text not null default '',
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);
create index if not exists routes_user_updated on public.routes (user_id, updated_at);
alter table public.routes enable row level security;

drop policy if exists "solo mis rutas" on public.routes;
create policy "solo mis rutas" on public.routes
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

-- updated_at lo pone siempre el servidor (sirve para sincronizar)
create or replace function public.routes_touch() returns trigger
language plpgsql as $$
begin
  new.updated_at := clock_timestamp();
  new.user_id := auth.uid();
  return new;
end; $$;
drop trigger if exists routes_touch on public.routes;
create trigger routes_touch before insert or update on public.routes
  for each row execute function public.routes_touch();

grant select, insert, update on public.routes to authenticated;

-- ============================================================================
-- Puntos marcados por cada usuario (v1.0.20)
create table if not exists public.points (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null,
  lat double precision not null default 0,
  lon double precision not null default 0,
  title text not null default '',
  note text not null default '',
  cat int not null default 6,
  time bigint not null default 0,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);
create index if not exists points_user_updated on public.points (user_id, updated_at);
alter table public.points enable row level security;
drop policy if exists "solo mis puntos" on public.points;
create policy "solo mis puntos" on public.points
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());
drop trigger if exists points_touch on public.points;
create trigger points_touch before insert or update on public.points
  for each row execute function public.routes_touch();
grant select, insert, update on public.points to authenticated;

-- ============================================================================
-- Solicitudes de acceso desde la pantalla de inicio (v1.0.24)
-- Cualquiera puede mandar una; solo un administrador las lee y las borra.
create table if not exists public.access_requests (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null,
  phone text not null default '',
  uses text not null default '',
  device text not null default '',
  message text not null default '',
  created_at timestamptz not null default now()
);
create unique index if not exists access_requests_email on public.access_requests (lower(email));
alter table public.access_requests enable row level security;

drop policy if exists "solo admin ve solicitudes" on public.access_requests;
create policy "solo admin ve solicitudes" on public.access_requests
  for select using (public.is_admin());
drop policy if exists "solo admin borra solicitudes" on public.access_requests;
create policy "solo admin borra solicitudes" on public.access_requests
  for delete using (public.is_admin());
revoke all on public.access_requests from anon, authenticated;
grant select, delete on public.access_requests to authenticated;

-- Única entrada para quien no tiene cuenta: valida, recorta y limita los envíos.
-- Si ya hay una solicitud con ese correo no la cambia ni lo revela.
create or replace function public.request_access(p_name text, p_email text, p_phone text default '',
  p_uses text default '', p_device text default '', p_message text default '')
returns void language plpgsql security definer set search_path = public as $$
declare v_email text := lower(trim(coalesce(p_email, ''))); v_name text := trim(coalesce(p_name, ''));
begin
  if length(v_name) < 2 or length(v_name) > 80 then raise exception 'Escribe tu nombre'; end if;
  if length(v_email) > 120 or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then raise exception 'Escribe un correo válido'; end if;
  if (select count(*) from public.access_requests where created_at > now() - interval '1 hour') >= 20
     or (select count(*) from public.access_requests) >= 300 then
    raise exception 'Hay muchas solicitudes ahora mismo. Inténtalo más tarde';
  end if;
  insert into public.access_requests (name, email, phone, uses, device, message)
  values (v_name, v_email, left(trim(coalesce(p_phone, '')), 30), left(trim(coalesce(p_uses, '')), 80),
    left(trim(coalesce(p_device, '')), 40), left(trim(coalesce(p_message, '')), 600))
  on conflict do nothing;
end; $$;
revoke execute on function public.request_access(text, text, text, text, text, text) from public;
grant execute on function public.request_access(text, text, text, text, text, text) to anon, authenticated;

-- ============================================================================
-- Puente con Rancho (v1.0.25): columna profiles.suspended y funciones apps_status,
-- rancho_self_join y avanzada_self_join. El script está en el repositorio rancho (supabase.sql).
-- Prueba de 30 días (v1.0.26): columnas access_until, expired_apps, trial_reviewed y funciones
-- expire_trials, admin_trials, admin_extend y admin_trial_dismiss. Script en el repositorio rancho.
