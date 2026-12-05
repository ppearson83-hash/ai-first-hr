-- 0201 offers (Hiring lane): a job offer to a candidate, and their answer. An accepted offer becomes a task for an HR
-- admin to make the hire (employment.hire), so a named person still decides the hire; the hire then opens the
-- onboarding journey.

create table offer (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  candidate_name text not null check (length(candidate_name) between 1 and 200),
  candidate_email text not null check (length(candidate_email) between 3 and 200),
  org_unit_id uuid not null,
  title text not null check (length(title) between 1 and 200),
  start_date date not null,
  annual_salary numeric(12,2) not null check (annual_salary > 0),
  currency text not null default 'GBP' check (currency ~ '^[A-Z]{3}$'),
  hours_per_week numeric(4,1) not null default 37.5 check (hours_per_week > 0 and hours_per_week <= 48),
  respond_by date not null,
  status text not null default 'made' check (status in ('made', 'accepted', 'declined', 'withdrawn')),
  made_by uuid not null,
  response_note text check (length(response_note) <= 1000),
  responded_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, org_unit_id) references org_unit (tenant_id, id),
  foreign key (tenant_id, made_by) references person (tenant_id, id),
  check ((status in ('accepted', 'declined')) = (responded_at is not null))
);
comment on table offer is 'A job offer to a candidate: the job, team, start date and pay offered, and their answer.';
-- One open offer per candidate.
create unique index offer_one_open on offer (tenant_id, lower(candidate_email)) where status = 'made';

select app_isolate('offer');
-- Offers hold pay and a candidate's contact details: HR admins and recruiters only.
create policy offer_read on offer as restrictive for select using (app_has_role('hr_admin') or app_has_role('recruiter'));
create policy offer_write on offer as restrictive for insert with check (app_has_role('hr_admin') or app_has_role('recruiter'));
create policy offer_change on offer as restrictive for update using (app_has_role('hr_admin') or app_has_role('recruiter'));

grant select, insert on offer to app_user;
grant update (status, response_note, responded_at) on offer to app_user;
