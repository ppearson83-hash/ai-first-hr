-- 0002 leave: plans, requests and a ledger. A balance is the sum of ledger lines, never a stored figure.

create table leave_plan (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  code text not null check (code ~ '^[A-Z0-9_]{2,20}$'),
  name text not null,
  annual_days numeric(6,2) not null check (annual_days >= 0),
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, code)
);
comment on table leave_plan is 'A kind of leave, such as paid time off, with the days granted each year.';

create table leave_request (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  employment_id uuid not null,
  requester_person_id uuid not null,
  plan_id uuid not null,
  start_date date not null,
  end_date date not null,
  days numeric(6,2) not null check (days > 0),
  status text not null check (status in ('pending', 'approved', 'declined', 'cancelled')),
  approver_person_id uuid,
  decided_by uuid,
  decided_rule text,
  comment text,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, employment_id) references employment (tenant_id, id),
  foreign key (tenant_id, requester_person_id) references person (tenant_id, id),
  foreign key (tenant_id, plan_id) references leave_plan (tenant_id, id),
  foreign key (tenant_id, approver_person_id) references person (tenant_id, id),
  foreign key (tenant_id, decided_by) references person (tenant_id, id),
  check (end_date >= start_date),
  check (decided_by is null or decided_rule is null)
);
-- Overlap between live requests is checked by leave.request while it holds a lock on the employment row, so two
-- requests submitted at the same moment are checked one after the other. (An exclusion constraint would need
-- btree_gist, which the PGlite build used in tests cannot load.)
comment on table leave_request is 'A request for leave. A rule may approve it; otherwise the approver decides.';

create table leave_ledger (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  employment_id uuid not null,
  person_id uuid not null,
  plan_id uuid not null,
  entry_type text not null check (entry_type in ('grant', 'taken', 'reversal')),
  days numeric(6,2) not null,
  effective_date date not null,
  request_id uuid,
  reverses_line_id uuid,
  note text,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, employment_id) references employment (tenant_id, id),
  foreign key (tenant_id, person_id) references person (tenant_id, id),
  foreign key (tenant_id, plan_id) references leave_plan (tenant_id, id),
  foreign key (tenant_id, request_id) references leave_request (tenant_id, id),
  foreign key (tenant_id, reverses_line_id) references leave_ledger (tenant_id, id)
);
comment on table leave_ledger is 'Append-only leave lines: grants add days, taken removes them, a reversal undoes a line.';
create trigger leave_ledger_append_only before update or delete on leave_ledger for each row execute function refuse_change();

select app_isolate('leave_plan');
select app_isolate('leave_request');
select app_isolate('leave_ledger');

create policy leave_request_read on leave_request as restrictive for select using (
  app_has_role('hr_admin') or requester_person_id = app_person_id() or approver_person_id = app_person_id()
);
create policy leave_ledger_read on leave_ledger as restrictive for select using (
  app_has_role('hr_admin') or person_id = app_person_id()
);

grant select on leave_plan to app_user;
grant select, insert, update on leave_request to app_user;
grant select, insert on leave_ledger to app_user;
