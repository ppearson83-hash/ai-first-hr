import { z } from 'zod';

const uuid = (d: string) => z.uuid().describe(d);
const ts = (d: string) => z.string().describe(`${d} (timestamp).`);
const date = (d: string) => z.string().describe(`${d} (YYYY-MM-DD).`);
const n = <T extends z.ZodTypeAny>(s: T) => s.nullable().describe(s.description ?? '');
const tenant = uuid('The organisation this row belongs to. Set by the server; never visible across organisations.');

/** Record types of the Hiring and journeys module, one per table it adds. Merged into src/schema/entities.ts. */
export const entities: Record<string, z.ZodObject> = {
  journey_template: z.object({
    tenant_id: tenant,
    id: uuid('Journey id.'),
    kind: z.enum(['onboarding', 'offboarding']).describe('What starts the journey: onboarding when someone is hired, offboarding when an employment ends.'),
    name: z.string().describe('Journey name, such as UK onboarding.'),
    hr_contact_person_id: uuid('The HR person who gets the HR steps.'),
    retired_at: n(ts('When the journey stopped being used; empty while live')),
    created_at: ts('When the journey was created'),
  }).describe('A journey of steps opened as tasks when something happens, such as onboarding on a hire.'),
  journey_step: z.object({
    tenant_id: tenant,
    id: uuid('Step id.'),
    template_id: uuid('The journey this step belongs to.'),
    position: z.number().int().describe('Order of the step in the journey.'),
    title: z.string().describe('What to do, in a few words.'),
    detail: n(z.string().describe('More about the step: why and how.')),
    assignee: z.enum(['hr', 'manager', 'new_joiner', 'leaver']).describe("Who does it: the journey's HR contact, the person's manager, the new joiner (onboarding) or the leaver (offboarding)."),
    due_offset_days: z.number().int().describe('Days from the start date (onboarding) or last day (offboarding) it is due; negative is before it.'),
    action: n(z.record(z.string(), z.unknown()).describe('The command that does the step, with suggested input.')),
    removed_at: n(ts('When the step was taken out of the journey; empty while in it')),
    created_at: ts('When the step was added'),
  }).describe('One step of a journey: who does it, what, and how many days from the start date it is due.'),
  offer: z.object({
    tenant_id: tenant,
    id: uuid('Offer id.'),
    candidate_name: z.string().describe("Candidate's full name."),
    candidate_email: z.string().describe("Candidate's own email address."),
    org_unit_id: uuid('Team the job is in.'),
    title: z.string().describe('Job title offered.'),
    start_date: date('Proposed first day'),
    annual_salary: z.number().describe('Yearly pay before tax offered.'),
    currency: z.string().describe('Currency code, such as GBP.'),
    hours_per_week: z.number().describe('Contracted hours a week.'),
    respond_by: date('Date the candidate should answer by'),
    status: z.enum(['made', 'accepted', 'declined', 'withdrawn']).describe('made (waiting for an answer), accepted, declined or withdrawn.'),
    made_by: uuid('Who made the offer.'),
    response_note: n(z.string().describe("The candidate's reason, or why it was withdrawn.")),
    responded_at: n(ts('When the candidate answered')),
    created_at: ts('When the offer was made'),
  }).describe('A job offer to a candidate: the job, team, start date and pay offered, and their answer.'),
};
