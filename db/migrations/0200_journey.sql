-- 0200 journeys (Hiring lane): an onboarding journey is a list of steps, each for HR, the manager or the new joiner,
-- due a number of days before or after the start date. When someone is hired, the Hiring module's reaction opens one
-- task per step in the shared inbox. Undoing the hire cancels those tasks.

create table journey_template (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  kind text not null check (kind in ('onboarding')),
  name text not null check (length(name) between 1 and 120),
  hr_contact_person_id uuid not null,
  retired_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, hr_contact_person_id) references person (tenant_id, id)
);
comment on table journey_template is 'A journey of steps opened as tasks when something happens, such as onboarding on a hire.';
-- One live onboarding journey per organisation, so every hire gets the same steps.
create unique index journey_template_live on journey_template (tenant_id, kind) where retired_at is null;

create table journey_step (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  template_id uuid not null,
  position int not null check (position between 1 and 1000),
  title text not null check (length(title) between 1 and 200),
  detail text check (length(detail) <= 2000),
  assignee text not null check (assignee in ('hr', 'manager', 'new_joiner')),
  due_offset_days int not null check (due_offset_days between -365 and 365),
  action jsonb check (action is null or (jsonb_typeof(action) = 'object' and action ? 'command')),
  removed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, template_id) references journey_template (tenant_id, id)
);
comment on table journey_step is 'One step of a journey: who does it, what, and how many days from the start date it is due.';
create index journey_step_template on journey_step (tenant_id, template_id) where removed_at is null;

select app_isolate('journey_template');
select app_isolate('journey_step');

-- Everyone in the organisation may read the journey (a new joiner can see what is coming). Only HR admins change it.
create policy journey_template_write on journey_template as restrictive for insert with check (app_has_role('hr_admin'));
create policy journey_template_change on journey_template as restrictive for update using (app_has_role('hr_admin'));
create policy journey_step_write on journey_step as restrictive for insert with check (app_has_role('hr_admin'));
create policy journey_step_change on journey_step as restrictive for update using (app_has_role('hr_admin'));

grant select, insert on journey_template, journey_step to app_user;
grant update (retired_at, hr_contact_person_id) on journey_template to app_user;
grant update (position, removed_at) on journey_step to app_user;
