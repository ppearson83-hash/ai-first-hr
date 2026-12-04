-- 0003: the role that runs the migrations (and connects for the app) must be able to SET ROLE app_user.
-- On Postgres 16+ a non-superuser that creates a role gets ADMIN on it but not SET, so Neon's owner role was
-- refused "permission denied to set role app_user". Superusers (CI, PGlite) already pass; the grant is harmless there.
do $$ begin
  if not exists (
    select 1 from pg_auth_members m
     where m.roleid = 'app_user'::regrole and m.member = (select oid from pg_roles where rolname = current_user)
       and m.set_option
  ) then
    execute format('grant app_user to %I with set true, inherit false', current_user);
  end if;
end $$;
