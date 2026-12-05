-- 0005 task: one shared inbox. Any module puts work in front of a named person here (approve this, give feedback,
-- finish an onboarding step), so a person and their assistant see everything that needs them in one list instead of
-- one inbox per module. Tasks are opened by commands and by cross-module reactions, inside the command's transaction.

create table task (
  tenant_id uuid not null default app_tenant_id() references tenant(id),
  id uuid not null default gen_random_uuid() primary key,
  assignee_person_id uuid not null,
  about_person_id uuid,
  module text not null check (module ~ '^[a-z][a-z0-9_]{1,30}$'),
  kind text not null check (kind ~ '^[a-z][a-z0-9_.]{1,60}$'),
  title text not null check (length(title) between 1 and 200),
  detail text check (length(detail) <= 2000),
  action jsonb check (action is null or (jsonb_typeof(action) = 'object' and action ? 'command')),
  source_event_id uuid,
  due_date date,
  status text not null default 'open' check (status in ('open', 'done', 'dismissed', 'cancelled')),
  closed_by uuid,
  closed_note text check (length(closed_note) <= 1000),
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, assignee_person_id) references person (tenant_id, id),
  foreign key (tenant_id, about_person_id) references person (tenant_id, id),
  foreign key (tenant_id, source_event_id) references event_log (tenant_id, id),
  foreign key (tenant_id, closed_by) references person (tenant_id, id),
  check ((status = 'open') = (closed_at is null))
);
comment on table task is 'Shared inbox: work any module puts in front of a named person, with the command that does it.';
create index task_open on task (tenant_id, assignee_person_id) where status = 'open';
create index task_source on task (tenant_id, source_event_id) where source_event_id is not null;

select app_isolate('task');
-- Only the assignee and HR admins see a task: "give feedback on Emery" must not be visible to Emery.
-- app.task_undo is set only inside app_cancel_tasks_of, for the one event being reversed, so an undo can cancel the
-- tasks that event opened for other people without relying on the function owner bypassing row security.
create policy task_read on task as restrictive for select using (
  app_has_role('hr_admin') or assignee_person_id = app_person_id()
  or source_event_id::text = current_setting('app.task_undo', true)
);
create policy task_change on task as restrictive for update using (
  app_has_role('hr_admin') or assignee_person_id = app_person_id()
  or source_event_id::text = current_setting('app.task_undo', true)
);
grant select, insert on task to app_user;
grant update (status, closed_by, closed_note, closed_at) on task to app_user;

-- Undo of an event cancels the open tasks it opened, including tasks assigned to other people (the update policy
-- would hide those from the undoing person). Only for an event that has really been reversed in this tenant.
create function app_cancel_tasks_of(reversed uuid) returns void language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from event_log e where e.tenant_id = app_tenant_id() and e.reverses_event_id = reversed) then
    return;
  end if;
  perform set_config('app.task_undo', reversed::text, true);
  update task set status = 'cancelled', closed_at = now(), closed_by = app_person_id(), closed_note = 'cancelled by undo'
   where tenant_id = app_tenant_id() and source_event_id = reversed and status = 'open';
  perform set_config('app.task_undo', '', true);
end $$;
revoke all on function app_cancel_tasks_of(uuid) from public;
grant execute on function app_cancel_tasks_of(uuid) to app_user;

-- Whether an event has been undone, for the task it opened: the assignee may not be able to see the undo event itself
-- (event_log is visible to its actor and subject only), and must not reopen a task whose cause is gone.
create function app_task_source_undone(task_id uuid) returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select exists (
    select 1 from task t join event_log e on e.tenant_id = t.tenant_id and e.reverses_event_id = t.source_event_id
     where t.id = task_id and t.tenant_id = app_tenant_id()
       and (app_has_role('hr_admin') or t.assignee_person_id = app_person_id()));
$$;
revoke all on function app_task_source_undone(uuid) from public;
grant execute on function app_task_source_undone(uuid) to app_user;
