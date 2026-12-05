-- 0102 people: job changes. A promotion, a move to another team or a new job title changes the core employment row
-- (title, org_unit_id), which every module reads, and keeps the same employment, so leave balances and anything else
-- tied to it carry on. This table is the history: what changed, from what, to what, from when and why. Pay is not here:
-- a pay change belongs to the Reward lane, which can react to the employment.changed event.
-- Who sees the history: the person, their current manager and HR admins. Only HR admins write it.

create table job_change (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  employment_id uuid not null,
  person_id uuid not null,
  kind text not null check (kind in ('promotion', 'transfer', 'title_change', 'demotion')),
  effective_date date not null,
  from_org_unit_id uuid not null,
  to_org_unit_id uuid not null,
  from_title text not null,
  to_title text not null check (length(to_title) between 1 and 200),
  reason text check (length(reason) <= 1000),
  undone_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, employment_id) references employment (tenant_id, id),
  foreign key (tenant_id, person_id) references person (tenant_id, id),
  foreign key (tenant_id, from_org_unit_id) references org_unit (tenant_id, id),
  foreign key (tenant_id, to_org_unit_id) references org_unit (tenant_id, id),
  check (from_org_unit_id <> to_org_unit_id or from_title <> to_title)
);
comment on table job_change is 'History of job changes (promotion, transfer, new title, demotion) on an employment. Seen by the person, their manager and HR admins.';
create index job_change_employment on job_change (tenant_id, employment_id, effective_date);

select app_isolate('job_change');

create policy job_change_read on job_change as restrictive for select
  using (app_has_role('hr_admin') or person_id = app_person_id() or people_is_manager_of(person_id));
create policy job_change_insert on job_change as restrictive for insert with check (app_has_role('hr_admin'));
create policy job_change_update on job_change as restrictive for update
  using (app_has_role('hr_admin')) with check (app_has_role('hr_admin'));

grant select, insert on job_change to app_user;
grant update (undone_at) on job_change to app_user;
