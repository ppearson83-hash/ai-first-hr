-- 0001 core: tenancy, claims, people, organisation, rules, agents, events.
-- Every table the application role can touch carries tenant_id with FORCED row-level security and the
-- restrictive policy tenant_isolation. test/leak.test.ts fails if a table breaks that rule.

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'app_user') then
    create role app_user nologin;
  end if;
exception when duplicate_object or unique_violation then
  null; -- another database on the same server created it first
end $$;

-- Claims are set by the server, inside each transaction, from a verified token:
--   select set_config('app.claims', '{"tenant_id":..., "person_id":..., "agent_id":..., "roles":[...]}', true)
-- No claims means no tenant, so every policy below returns no rows.
create function app_claims() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('app.claims', true), ''), '{}')::jsonb
$$;
create function app_tenant_id() returns uuid language sql stable as $$ select (app_claims()->>'tenant_id')::uuid $$;
create function app_person_id() returns uuid language sql stable as $$ select (app_claims()->>'person_id')::uuid $$;
create function app_agent_id() returns uuid language sql stable as $$ select (app_claims()->>'agent_id')::uuid $$;
create function app_has_role(r text) returns boolean language sql stable as $$
  select coalesce(app_claims()->'roles' ? r, false)
$$;

-- Adds the standard isolation to a table: forced RLS, the restrictive tenant policy, and a permissive base policy.
create function app_isolate(t regclass) returns void language plpgsql as $$
begin
  execute format('alter table %s enable row level security', t);
  execute format('alter table %s force row level security', t);
  execute format('create policy tenant_isolation on %s as restrictive for all using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
  execute format('create policy tenant_access on %s for all using (true) with check (true)', t);
end $$;

create table tenant (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid generated always as (id) stored not null unique,
  name text not null,
  slug text not null unique check (slug ~ '^[a-z0-9-]{2,40}$'),
  created_at timestamptz not null default now()
);
comment on table tenant is 'One customer organisation. A session sees only its own tenant row.';

create table person (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  display_name text not null check (length(display_name) between 1 and 200),
  work_email text not null check (work_email ~ '^[^@\s]+@[^@\s]+$'),
  roles text[] not null default '{employee}',
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, work_email)
);
comment on table person is 'A person in a tenant: employee, manager or admin. Roles: employee, hr_admin.';

create table org_unit (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  name text not null check (length(name) between 1 and 200),
  parent_id uuid,
  manager_person_id uuid,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, parent_id) references org_unit (tenant_id, id),
  foreign key (tenant_id, manager_person_id) references person (tenant_id, id)
);
comment on table org_unit is 'A team. Teams form a tree through parent_id; the manager approves for the team.';

create table employment (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  person_id uuid not null,
  org_unit_id uuid not null,
  title text not null check (length(title) between 1 and 200),
  start_date date not null,
  end_date date,
  rescinded_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, person_id) references person (tenant_id, id),
  foreign key (tenant_id, org_unit_id) references org_unit (tenant_id, id),
  check (end_date is null or end_date >= start_date)
);
comment on table employment is 'A person''s job in a team, from start_date to end_date. Rescinded hires keep their row.';

create table rule (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id text not null,
  version int not null check (version > 0),
  title text not null,
  definition jsonb not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id, version)
);
comment on table rule is 'Rules as data, versioned per tenant. A rule may only approve; otherwise a person decides.';

create table agent (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  name text not null,
  owner_person_id uuid not null,
  allowed_commands text[] not null default '{}',
  daily_limit int not null default 200 check (daily_limit >= 0),
  calls_day date,
  calls_today int not null default 0,
  disabled_at timestamptz,
  disabled_reason text,
  disabled_by uuid,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, id, owner_person_id),
  unique (tenant_id, name),
  foreign key (tenant_id, owner_person_id) references person (tenant_id, id),
  foreign key (tenant_id, disabled_by) references person (tenant_id, id)
);
comment on table agent is 'An AI agent identity: owner, allowed commands, daily call limit and kill switch.';

create table agent_call (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  agent_id uuid not null,
  person_id uuid not null,
  command text not null,
  mode text not null check (mode in ('dry_run', 'submit')),
  outcome text not null check (outcome in ('previewed', 'applied', 'refused', 'error')),
  error_code text,
  event_id uuid,
  rationale text,
  duration_ms int,
  called_at timestamptz not null default now(),
  foreign key (tenant_id, agent_id) references agent (tenant_id, id),
  foreign key (tenant_id, person_id) references person (tenant_id, id)
);
comment on table agent_call is 'Trace: one row per agent call, allowed or refused.';

create table event_log (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  seq bigint generated always as identity unique,
  event_type text not null,
  subject_type text not null,
  subject_id uuid not null,
  subject_person_id uuid,
  command text not null,
  input jsonb not null default '{}',
  payload jsonb not null default '{}',
  explanation jsonb not null,
  rationale text,
  reverses_event_id uuid,
  idempotency_key text,
  actor_person_id uuid,
  via_agent_id uuid,
  recorded_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, reverses_event_id) references event_log (tenant_id, id),
  foreign key (tenant_id, actor_person_id) references person (tenant_id, id),
  foreign key (tenant_id, via_agent_id) references agent (tenant_id, id)
);
comment on table event_log is 'Append-only events with an explanation. An undo is a new event pointing at the one it reverses.';
create unique index event_log_one_undo on event_log (tenant_id, reverses_event_id) where reverses_event_id is not null;

-- The server, not the caller, sets who acted and when.
create function event_log_server_set() returns trigger language plpgsql as $$
begin
  if app_tenant_id() is not null then
    new.tenant_id := app_tenant_id();
    new.actor_person_id := app_person_id();
    new.via_agent_id := app_agent_id();
    new.recorded_at := now();
  end if;
  return new;
end $$;
create trigger event_log_server_set before insert on event_log for each row execute function event_log_server_set();

create function refuse_change() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = 'P0001';
end $$;
create trigger event_log_append_only before update or delete on event_log for each row execute function refuse_change();
create trigger event_log_no_truncate before truncate on event_log execute function refuse_change();

-- seq is one sequence for all tenants, so a tenant's feed has gaps; it reveals only roughly how busy others are.
create table outbox (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  event_id uuid not null,
  topic text not null,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  foreign key (tenant_id, event_id) references event_log (tenant_id, id)
);
comment on table outbox is 'Integration messages written in the same transaction as their event.';

create table command_receipt (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  person_id uuid not null,
  command text not null,
  idempotency_key text not null,
  input_hash text not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, person_id, command, idempotency_key)
);
comment on table command_receipt is 'Idempotency: the same key from the same person returns the first result.';

-- Tokens are looked up before the tenant is known, so this table has no tenant policy and no grant to app_user.
-- Only app_resolve_token reads it.
create table api_token (
  token_hash text primary key,
  tenant_id uuid not null references tenant(id),
  person_id uuid not null,
  agent_id uuid,
  label text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  foreign key (tenant_id, person_id) references person (tenant_id, id),
  -- An agent token always acts for the agent's owner.
  foreign key (tenant_id, agent_id, person_id) references agent (tenant_id, id, owner_person_id)
);
revoke all on api_token from public;

create function app_resolve_token(p_hash text)
returns table (tenant_id uuid, person_id uuid, agent_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select t.tenant_id, t.person_id, t.agent_id from api_token t where t.token_hash = p_hash and t.revoked_at is null
$$;
revoke all on function app_resolve_token(text) from public;
grant execute on function app_resolve_token(text) to app_user;

select app_isolate('tenant');
select app_isolate('person');
select app_isolate('org_unit');
select app_isolate('employment');
select app_isolate('rule');
select app_isolate('agent');
select app_isolate('agent_call');
select app_isolate('event_log');
select app_isolate('outbox');
select app_isolate('command_receipt');

-- Narrower reads inside a tenant.
create policy agent_call_read on agent_call as restrictive for select using (
  app_has_role('hr_admin') or person_id = app_person_id()
  or exists (select 1 from agent a where a.id = agent_call.agent_id and a.owner_person_id = app_person_id())
);
create policy event_log_read on event_log as restrictive for select using (
  app_has_role('hr_admin') or actor_person_id = app_person_id() or subject_person_id = app_person_id()
);
create policy receipt_own on command_receipt as restrictive for all using (person_id = app_person_id())
  with check (person_id = app_person_id());

grant select on tenant to app_user;
grant select, insert, update on person, org_unit, employment to app_user;
grant select on rule to app_user;
grant select, update (calls_day, calls_today, disabled_at, disabled_reason, disabled_by) on agent to app_user;
grant select, insert on agent_call, event_log, outbox, command_receipt to app_user;
