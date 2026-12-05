-- 0100 people: personal details and emergency contacts. What a new joiner fills in during onboarding and keeps up to
-- date after: legal and preferred name, pronouns, date of birth, personal contact details, home address (UK first)
-- and the people to call in an emergency. One row of details per person; any number of emergency contacts.
-- Who sees what: the person and HR admins see everything. A person's current manager also sees their emergency
-- contacts (the manager is the one who has to make the call), but not their other personal details.

create table personal_details (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  person_id uuid not null,
  legal_name text check (length(legal_name) between 1 and 200),
  preferred_name text check (length(preferred_name) between 1 and 100),
  pronouns text check (length(pronouns) between 1 and 40),
  date_of_birth date,
  personal_email text check (personal_email ~ '^[^@\s]+@[^@\s]+$' and length(personal_email) <= 200),
  personal_phone text check (personal_phone ~ '^\+?[0-9 ()-]{7,20}$' and length(regexp_replace(personal_phone, '[^0-9]', '', 'g')) >= 7),
  address_line1 text check (length(address_line1) between 1 and 200),
  address_line2 text check (length(address_line2) between 1 and 200),
  town text check (length(town) between 1 and 100),
  postcode text check (length(postcode) between 2 and 12),
  country text not null default 'GB' check (country ~ '^[A-Z]{2}$'),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, person_id),
  foreign key (tenant_id, person_id) references person (tenant_id, id)
);
comment on table personal_details is 'A person''s own details: legal and preferred name, pronouns, date of birth, personal contact and home address. Seen by the person and HR admins only.';

create table emergency_contact (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  person_id uuid not null,
  name text not null check (length(name) between 1 and 200),
  relationship text not null check (length(relationship) between 1 and 60),
  phone text not null check (phone ~ '^\+?[0-9 ()-]{7,20}$' and length(regexp_replace(phone, '[^0-9]', '', 'g')) >= 7),
  email text check (email ~ '^[^@\s]+@[^@\s]+$' and length(email) <= 200),
  priority int not null default 1 check (priority between 1 and 9),
  removed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, person_id) references person (tenant_id, id)
);
comment on table emergency_contact is 'Who to call if something happens to a person at work, in order of priority. Seen by the person, their current manager and HR admins.';
-- What each update replaced, so undo can put it back without copying personal data into the append-only event log
-- (whose payload holds only field names and this row's id). Kept under the same row security as the details.
create table personal_details_change (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  person_id uuid not null,
  fields text[] not null,
  before jsonb not null,
  after jsonb not null,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, person_id) references person (tenant_id, id)
);
comment on table personal_details_change is 'The values one update of personal details replaced and set, for undo. Seen by the person and HR admins only.';

create index emergency_contact_person on emergency_contact (tenant_id, person_id) where removed_at is null;

select app_isolate('personal_details');
select app_isolate('emergency_contact');
select app_isolate('personal_details_change');

-- Whether the signed-in person manages someone's current (or future, for a joiner not yet started) team, while the
-- team is active. Reads employment and org_unit as the caller (no
-- security definer): both are readable across the tenant.
create function people_is_manager_of(subject uuid) returns boolean language sql stable as $$
  select exists (
    select 1 from employment e join org_unit u on u.id = e.org_unit_id
     where e.person_id = subject and e.rescinded_at is null and (e.end_date is null or e.end_date >= current_date)
       and u.archived_at is null and u.manager_person_id = app_person_id() and app_person_id() is not null)
$$;

create policy personal_details_own on personal_details as restrictive for all
  using (app_has_role('hr_admin') or person_id = app_person_id())
  with check (app_has_role('hr_admin') or person_id = app_person_id());

create policy personal_details_change_own on personal_details_change as restrictive for all
  using (app_has_role('hr_admin') or person_id = app_person_id())
  with check (app_has_role('hr_admin') or person_id = app_person_id());

create policy emergency_contact_read on emergency_contact as restrictive for select
  using (app_has_role('hr_admin') or person_id = app_person_id() or people_is_manager_of(person_id));
create policy emergency_contact_insert on emergency_contact as restrictive for insert
  with check (app_has_role('hr_admin') or person_id = app_person_id());
create policy emergency_contact_update on emergency_contact as restrictive for update
  using (app_has_role('hr_admin') or person_id = app_person_id())
  with check (app_has_role('hr_admin') or person_id = app_person_id());

grant select, insert on personal_details, emergency_contact, personal_details_change to app_user;
grant update (legal_name, preferred_name, pronouns, date_of_birth, personal_email, personal_phone, address_line1,
  address_line2, town, postcode, country, updated_at) on personal_details to app_user;
grant update (removed_at) on emergency_contact to app_user;
grant execute on function people_is_manager_of(uuid) to app_user;
