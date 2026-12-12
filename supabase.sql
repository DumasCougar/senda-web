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

-- Permisos para la API (el proyecto no da acceso automático a tablas nuevas)
grant usage on schema public to anon, authenticated;
grant select, update on public.profiles to authenticated;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.touch() to authenticated;
grant execute on function public.admin_set_password(uuid, text) to authenticated;
grant execute on function public.admin_delete_user(uuid) to authenticated;
