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

-- Ubicación de los usuarios (el administrador ve la última posición de cada uno)
create table if not exists public.locations (
  user_id uuid primary key references auth.users(id) on delete cascade,
  lat double precision,
  lon double precision,
  accuracy real,
  updated_at timestamptz default now(),
  sharing boolean not null default true
);
alter table public.locations enable row level security;

create or replace function public.report_location(p_lat double precision, p_lon double precision, p_acc real)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return; end if;
  insert into public.locations (user_id, lat, lon, accuracy, updated_at)
  values (auth.uid(), p_lat, p_lon, p_acc, now())
  on conflict (user_id) do update set lat = excluded.lat, lon = excluded.lon, accuracy = excluded.accuracy, updated_at = now()
  where public.locations.sharing;
end; $$;

create or replace function public.set_location_sharing(p_on boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into public.locations (user_id, sharing) values (auth.uid(), p_on)
  on conflict (user_id) do update set sharing = p_on,
    lat = case when p_on then public.locations.lat else null end,
    lon = case when p_on then public.locations.lon else null end;
end; $$;

create or replace function public.my_location_sharing() returns boolean
language sql security definer stable set search_path = public as $$
  select coalesce((select sharing from public.locations where user_id = auth.uid()), true);
$$;

create or replace function public.admin_locations()
returns table (user_id uuid, name text, email text, approved boolean, lat double precision, lon double precision,
  accuracy real, updated_at timestamptz, sharing boolean)
language plpgsql security definer stable set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Solo administradores'; end if;
  return query select p.id, p.name, p.email, p.approved, l.lat, l.lon, l.accuracy, l.updated_at, coalesce(l.sharing, true)
    from public.profiles p left join public.locations l on l.user_id = p.id
    order by l.updated_at desc nulls last;
end; $$;

grant execute on function public.report_location(double precision, double precision, real) to authenticated;
grant execute on function public.set_location_sharing(boolean) to authenticated;
grant execute on function public.my_location_sharing() to authenticated;
grant execute on function public.admin_locations() to authenticated;
