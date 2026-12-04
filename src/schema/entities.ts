import { z } from 'zod';
import { moduleEntities } from '../modules/entities.ts';

/**
 * The self-describing schema: one typed, described definition per table the application reads. `describe` returns
 * these as JSON Schema, and test/schema.test.ts checks that every column in the database is here and every field here
 * is in the database, so the description cannot drift from the truth.
 */
const uuid = (d: string) => z.uuid().describe(d);
const date = (d: string) => z.string().describe(`${d} (YYYY-MM-DD).`);
const ts = (d: string) => z.string().describe(`${d} (timestamp).`);
/** Nullable, keeping the description on the outer schema so JSON Schema shows it. */
const n = <T extends z.ZodTypeAny>(s: T) => s.nullable().describe(s.description ?? '');
/** Roles a person can hold. Managers are not a role: a manager is whoever a team names. */
export const ROLES = ['employee', 'hr_admin', 'recruiter', 'reward_admin', 'payroll_admin', 'learning_admin', 'people_analyst'] as const;
const tenant = uuid('The organisation this row belongs to. Set by the server; never visible across organisations.');

export const coreEntities = {
  tenant: z.object({
    id: uuid('Organisation id.'),
    tenant_id: uuid('Same as id; lets the standard tenant policy apply.'),
    name: z.string().describe('Organisation name.'),
    slug: z.string().describe('Short unique name in lower case.'),
    created_at: ts('When the organisation was created'),
  }).describe('A customer organisation.'),
  person: z.object({
    tenant_id: tenant,
    id: uuid('Person id.'),
    display_name: z.string().describe('Name shown to colleagues.'),
    work_email: z.string().describe('Work email address, unique in the organisation.'),
    roles: z.array(z.enum(ROLES)).describe('Roles: employee (everyone), hr_admin (people administration), recruiter, reward_admin, payroll_admin, learning_admin, people_analyst.'),
    created_at: ts('When the person was added'),
  }).describe('A person in the organisation.'),
  org_unit: z.object({
    tenant_id: tenant,
    id: uuid('Team id.'),
    name: z.string().describe('Team name.'),
    parent_id: n(uuid('Parent team; empty for the top team.')),
    manager_person_id: n(uuid('Manager of the team, who approves for its members.')),
    archived_at: n(ts('When the team was archived; empty while active')),
    created_at: ts('When the team was created'),
  }).describe('A team in the organisation tree.'),
  employment: z.object({
    tenant_id: tenant,
    id: uuid('Employment id.'),
    person_id: uuid('The person employed.'),
    org_unit_id: uuid('The team they work in.'),
    title: z.string().describe('Job title.'),
    start_date: date('First day of employment'),
    end_date: n(date('Last day of employment; empty while employed')),
    rescinded_at: n(ts('When the hire was undone; empty otherwise')),
    created_at: ts('When the employment was recorded'),
  }).describe("A person's job in a team."),
  rule: z.object({
    tenant_id: tenant,
    id: z.string().describe('Rule id, such as LEAVE-AUTO.'),
    version: z.number().int().describe('Version; the highest active version applies.'),
    title: z.string().describe('What the rule does, in plain words.'),
    definition: z.record(z.string(), z.unknown()).describe('Checks the rule makes and what happens when they pass.'),
    active: z.boolean().describe('Whether this version can apply.'),
    created_at: ts('When the version was added'),
  }).describe('A rule as data. A rule may only approve; otherwise a person decides.'),
  agent: z.object({
    tenant_id: tenant,
    id: uuid('Agent id.'),
    name: z.string().describe('Agent name, unique in the organisation.'),
    owner_person_id: uuid('Person accountable for the agent.'),
    allowed_commands: z.array(z.string()).describe('Commands the agent may call; * for all.'),
    daily_limit: z.number().int().describe('Most calls a day.'),
    calls_day: n(date('Day the call count is for')),
    calls_today: z.number().int().describe('Calls made on calls_day.'),
    disabled_at: n(ts('When the kill switch was turned on; empty while the agent may act')),
    disabled_reason: z.string().nullable().describe('Why the kill switch is on.'),
    disabled_by: n(uuid('Person who switched the agent off.')),
    created_at: ts('When the agent was registered'),
  }).describe('An AI agent identity with limits and a kill switch.'),
  agent_call: z.object({
    tenant_id: tenant,
    id: uuid('Call id.'),
    agent_id: uuid('The agent that called.'),
    person_id: uuid('The person the agent acted for.'),
    command: z.string().describe('Command called.'),
    mode: z.enum(['dry_run', 'submit']).describe('Preview or submit.'),
    outcome: z.enum(['previewed', 'applied', 'refused', 'error']).describe('What happened.'),
    error_code: z.string().nullable().describe('Why it was refused, if it was.'),
    event_id: n(uuid('Event written, if applied.')),
    rationale: z.string().nullable().describe("The agent's stated reason."),
    duration_ms: z.number().int().nullable().describe('Time taken.'),
    called_at: ts('When the call was made'),
  }).describe('Trace of one agent call.'),
  event_log: z.object({
    tenant_id: tenant,
    id: uuid('Event id.'),
    seq: z.number().int().describe('Position in the feed; increases with every event.'),
    event_type: z.string().describe('What happened, such as leave.requested.'),
    subject_type: z.string().describe('Kind of record the event is about.'),
    subject_id: uuid('The record the event is about.'),
    subject_person_id: n(uuid('The person the event is about, if any.')),
    command: z.string().describe('Command that wrote the event.'),
    input: z.record(z.string(), z.unknown()).describe('Validated input of the command.'),
    payload: z.record(z.string(), z.unknown()).describe('Facts recorded by the command.'),
    explanation: z.record(z.string(), z.unknown()).describe('Why: rule, checks and decision.'),
    rationale: z.string().nullable().describe("The caller's stated reason."),
    reverses_event_id: n(uuid('Event this one undoes, if any.')),
    idempotency_key: z.string().nullable().describe('Key the caller sent to make retries safe.'),
    actor_person_id: n(uuid('Person who acted (set by the server).')),
    via_agent_id: n(uuid('Agent that acted for them, if any (set by the server).')),
    recorded_at: ts('When it was recorded (set by the server)'),
  }).describe('Append-only event with its explanation.'),
  outbox: z.object({
    tenant_id: tenant,
    id: uuid('Message id.'),
    event_id: uuid('Event the message announces.'),
    topic: z.string().describe('Event type.'),
    payload: z.record(z.string(), z.unknown()).describe('Message body: ids only.'),
    created_at: ts('When written'),
    sent_at: n(ts('When delivered; empty until then')),
  }).describe('Integration messages, written with their event.'),
  command_receipt: z.object({
    tenant_id: tenant,
    person_id: uuid('Person who submitted.'),
    command: z.string().describe('Command submitted.'),
    idempotency_key: z.string().describe('Key sent with the submit.'),
    input_hash: z.string().describe('Hash of the input, so a key reused with different input is refused.'),
    result: z.record(z.string(), z.unknown()).describe('Result returned the first time.'),
    created_at: ts('When first submitted'),
  }).describe('Makes retries safe: the same key returns the first result.'),
  leave_plan: z.object({
    tenant_id: tenant,
    id: uuid('Plan id.'),
    code: z.string().describe('Short code, such as PTO.'),
    name: z.string().describe('Plan name.'),
    annual_days: z.number().describe('Days granted each year.'),
    created_at: ts('When created'),
  }).describe('A kind of leave.'),
  leave_request: z.object({
    tenant_id: tenant,
    id: uuid('Request id.'),
    employment_id: uuid('Employment the leave is taken from.'),
    requester_person_id: uuid('Person asking for leave.'),
    plan_id: uuid('Plan the days come from.'),
    start_date: date('First day off'),
    end_date: date('Last day off'),
    days: z.number().describe('Working days requested.'),
    status: z.enum(['pending', 'approved', 'declined', 'cancelled']).describe('Where the request is.'),
    approver_person_id: n(uuid('Person who decides if the rule does not approve.')),
    decided_by: n(uuid('Person who decided, if a person did.')),
    decided_rule: z.string().nullable().describe('Rule and version that approved it, if a rule did.'),
    comment: z.string().nullable().describe('Note from the requester.'),
    created_at: ts('When requested'),
    decided_at: n(ts('When decided')),
  }).describe('A request for leave.'),
  leave_ledger: z.object({
    tenant_id: tenant,
    id: uuid('Line id.'),
    employment_id: uuid('Employment the line belongs to.'),
    person_id: uuid('Person the line belongs to.'),
    plan_id: uuid('Plan of the line.'),
    entry_type: z.enum(['grant', 'taken', 'reversal']).describe('Grant adds days, taken removes them, reversal undoes a line.'),
    days: z.number().describe('Days added (positive) or removed (negative).'),
    effective_date: date('Date the line counts from'),
    request_id: n(uuid('Request that caused the line, if any.')),
    reverses_line_id: n(uuid('Line this one reverses, if any.')),
    note: z.string().nullable().describe('Why the line was written.'),
    created_at: ts('When written'),
  }).describe('Append-only leave lines; the balance is their sum.'),
  task: z.object({
    tenant_id: tenant,
    id: uuid('Task id.'),
    assignee_person_id: uuid('Person the task is for.'),
    about_person_id: n(uuid('Person the task is about, if any (they do not see it unless they are the assignee).')),
    module: z.string().describe('Module that opened the task, such as growth.'),
    kind: z.string().describe('What kind of work, such as leave.approve or feedback.give.'),
    title: z.string().describe('What needs doing, in plain words.'),
    detail: z.string().nullable().describe('More context for the person or their assistant.'),
    action: z.record(z.string(), z.unknown()).nullable().describe('The command that does the work and suggested input: {command, input}.'),
    source_event_id: n(uuid('Event that opened the task; undoing it cancels the task.')),
    due_date: n(date('When it should be done by')),
    status: z.enum(['open', 'done', 'dismissed', 'cancelled']).describe('open until done or dismissed by the person, or cancelled by an undo.'),
    closed_by: n(uuid('Person who closed it.')),
    closed_note: z.string().nullable().describe('Note left when it was closed.'),
    closed_at: n(ts('When it was closed')),
    created_at: ts('When it was opened'),
  }).describe('Shared inbox item: work any module puts in front of a named person.'),
} as const;

function merge(): Record<string, z.ZodObject> {
  const all: Record<string, z.ZodObject> = { ...coreEntities };
  for (const [mod, es] of Object.entries(moduleEntities)) {
    for (const [name, e] of Object.entries(es)) {
      if (name in all) throw new Error(`module ${mod} redefines record type ${name}`);
      all[name] = e;
    }
  }
  return all;
}

/** Core record types plus every module's. test/schema.test.ts checks this matches the database exactly. */
export const entities = merge();
