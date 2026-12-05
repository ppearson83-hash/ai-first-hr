-- 0400 time: holiday calendars and working patterns, so leave is counted in the days a person actually works.

create table holiday_calendar (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  code text not null check (code ~ '^[A-Z0-9_]{2,30}$'),
  name text not null,
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, code)
);
create unique index holiday_calendar_one_default on holiday_calendar (tenant_id) where is_default;
comment on table holiday_calendar is 'A set of public or company holidays, such as the bank holidays of England and Wales.';

create table holiday (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  calendar_id uuid not null,
  holiday_date date not null,
  name text not null,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, calendar_id, holiday_date),
  foreign key (tenant_id, calendar_id) references holiday_calendar (tenant_id, id)
);
comment on table holiday is 'A day off for everyone on a calendar. Leave is not counted on it.';

create table work_pattern (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  employment_id uuid not null,
  weekdays smallint[] not null check (cardinality(weekdays) between 1 and 7 and weekdays <@ array[1,2,3,4,5,6,7]::smallint[]),
  calendar_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, employment_id),
  foreign key (tenant_id, employment_id) references employment (tenant_id, id),
  foreign key (tenant_id, calendar_id) references holiday_calendar (tenant_id, id)
);
comment on table work_pattern is 'The weekdays a job is worked (1 Monday to 7 Sunday) and its holiday calendar. Without one, Monday to Friday and the default calendar.';

select app_isolate('holiday_calendar');
select app_isolate('holiday');
select app_isolate('work_pattern');

-- Everyone in the organisation may read calendars, holidays and working days; only commands for HR admins write them.
grant select, insert, update, delete on holiday_calendar to app_user;
grant select, insert, delete on holiday to app_user;
grant select, insert, update, delete on work_pattern to app_user;
