-- 0004: tokens can expire. Demo sign-in issues short-lived tokens; seeded and long-lived tokens leave it null.
alter table api_token add column expires_at timestamptz;

create or replace function app_resolve_token(p_hash text)
returns table (tenant_id uuid, person_id uuid, agent_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select t.tenant_id, t.person_id, t.agent_id from api_token t
   where t.token_hash = p_hash and t.revoked_at is null and (t.expires_at is null or t.expires_at > now())
$$;
revoke all on function app_resolve_token(text) from public;
grant execute on function app_resolve_token(text) to app_user;
