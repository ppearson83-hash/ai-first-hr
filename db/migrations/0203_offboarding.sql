-- 0203 offboarding (Hiring lane): journeys may also be offboarding, opened when an employment ends, with steps for
-- the leaver as well as HR and the manager.
alter table journey_template drop constraint journey_template_kind_check;
alter table journey_template add constraint journey_template_kind_check check (kind in ('onboarding', 'offboarding'));
alter table journey_step drop constraint journey_step_assignee_check;
alter table journey_step add constraint journey_step_assignee_check check (assignee in ('hr', 'manager', 'new_joiner', 'leaver'));
comment on table journey_template is 'A journey of steps opened as tasks: onboarding on a hire, offboarding when an employment ends.';
comment on table journey_step is 'One step of a journey: who does it, what, and how many days from the start date or last day it is due.';
