-- 0101 people: ending employment. The leaving date itself is employment.end_date (core), which every module already
-- reads; this table holds why and how the employment ended: the reason, when notice was given, the UK statutory
-- minimum notice that applied, and how many days short of it the notice was. Seen by the person and HR admins only:
-- colleagues and managers see the leaving date, never the reason.

create table employment_end (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  employment_id uuid not null,
  person_id uuid not null,
  reason text not null check (reason in ('resignation', 'retirement', 'dismissal', 'gross_misconduct', 'redundancy', 'end_of_contract', 'mutual_agreement')),
  notice_given_on date not null,
  last_day date not null,
  statutory_notice_days int not null check (statutory_notice_days between 0 and 84),
  notice_short_days int not null default 0 check (notice_short_days >= 0),
  note text check (length(note) <= 1000),
  undone_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, employment_id) references employment (tenant_id, id),
  foreign key (tenant_id, person_id) references person (tenant_id, id),
  check (last_day >= notice_given_on)
);
comment on table employment_end is 'Why and how an employment ended: reason, notice given, UK statutory minimum notice. Seen by the person and HR admins only.';
-- At most one current record per employment.
create unique index employment_end_current on employment_end (tenant_id, employment_id) where undone_at is null;

select app_isolate('employment_end');

create policy employment_end_own on employment_end as restrictive for all
  using (app_has_role('hr_admin') or person_id = app_person_id())
  with check (app_has_role('hr_admin'));

grant select, insert on employment_end to app_user;
grant update (undone_at) on employment_end to app_user;
