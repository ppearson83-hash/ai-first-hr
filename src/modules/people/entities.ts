import { z } from 'zod';

/** Record types of the People and organisation module, one per table it adds. Merged into src/schema/entities.ts. */
const uuid = (d: string) => z.uuid().describe(d);
const ts = (d: string) => z.string().describe(`${d} (timestamp).`);
const n = <T extends z.ZodTypeAny>(s: T) => s.nullable().describe(s.description ?? '');
const tenant = uuid('The organisation this row belongs to. Set by the server; never visible across organisations.');

export const entities: Record<string, z.ZodObject> = {
  personal_details: z.object({
    tenant_id: tenant,
    id: uuid('Details id.'),
    person_id: uuid('The person these details belong to.'),
    legal_name: z.string().nullable().describe('Full legal name, as on a passport or payroll.'),
    preferred_name: z.string().nullable().describe('Name the person likes to be called by.'),
    pronouns: z.string().nullable().describe('Pronouns, such as she/her, he/him or they/them.'),
    date_of_birth: n(z.string().describe('Date of birth (YYYY-MM-DD).')),
    personal_email: z.string().nullable().describe('Personal (not work) email.'),
    personal_phone: z.string().nullable().describe('Personal phone number.'),
    address_line1: z.string().nullable().describe('First line of home address.'),
    address_line2: z.string().nullable().describe('Second line of home address.'),
    town: z.string().nullable().describe('Town or city.'),
    postcode: z.string().nullable().describe('Postcode; a UK postcode is stored in its standard form.'),
    country: z.string().describe('Two-letter country code of the home address, such as GB.'),
    updated_at: ts('When the details last changed'),
  }).describe("A person's own details. Seen by the person and HR admins only."),
  personal_details_change: z.object({
    tenant_id: tenant,
    id: uuid('Change id.'),
    person_id: uuid('The person whose details changed.'),
    fields: z.array(z.string()).describe('Fields the update changed.'),
    before: z.record(z.string(), z.unknown()).describe('Values the update replaced, by field.'),
    after: z.record(z.string(), z.unknown()).describe('Values the update set, by field.'),
    created_at: ts('When the update was made'),
  }).describe('What one update of personal details replaced and set, so undo can put it back. Seen by the person and HR admins only.'),
  employment_end: z.object({
    tenant_id: tenant,
    id: uuid('Leaving record id.'),
    employment_id: uuid('The employment that ends.'),
    person_id: uuid('The person who is leaving.'),
    reason: z.enum(['resignation', 'retirement', 'dismissal', 'gross_misconduct', 'redundancy', 'end_of_contract', 'mutual_agreement']).describe('Why the employment ended.'),
    notice_given_on: z.string().describe('Day notice was given (YYYY-MM-DD).'),
    last_day: z.string().describe('Last day of employment (YYYY-MM-DD); the same as employment.end_date.'),
    statutory_notice_days: z.number().int().describe('UK statutory minimum notice that applied, in days.'),
    notice_short_days: z.number().int().describe('Days the notice given fell short of the statutory minimum; 0 if none.'),
    note: z.string().nullable().describe('Note from HR; the leaver can see it.'),
    undone_at: n(ts('When the leaving was undone and the employment reinstated; empty while it stands')),
    created_at: ts('When recorded'),
  }).describe('Why and how an employment ended. Seen by the person and HR admins only.'),
  job_change: z.object({
    tenant_id: tenant,
    id: uuid('Change id.'),
    employment_id: uuid('The employment that changed (it keeps its id).'),
    person_id: uuid('The person whose job changed.'),
    kind: z.enum(['promotion', 'transfer', 'title_change', 'demotion']).describe('What kind of change.'),
    effective_date: z.string().describe('Day the change took effect (YYYY-MM-DD).'),
    from_org_unit_id: uuid('Team before the change.'),
    to_org_unit_id: uuid('Team after the change.'),
    from_title: z.string().describe('Job title before the change.'),
    to_title: z.string().describe('Job title after the change.'),
    reason: z.string().nullable().describe('Why, for the record; the person and their manager can see it.'),
    undone_at: n(ts('When the change was undone; empty while it stands')),
    created_at: ts('When recorded'),
  }).describe('History of job changes on an employment. Seen by the person, their manager and HR admins.'),
  emergency_contact: z.object({
    tenant_id: tenant,
    id: uuid('Contact id.'),
    person_id: uuid('The person this is an emergency contact for.'),
    name: z.string().describe('Name of the contact.'),
    relationship: z.string().describe('How they are related, such as partner, parent or friend.'),
    phone: z.string().describe('Phone number to call.'),
    email: z.string().nullable().describe('Email address, if given.'),
    priority: z.number().int().describe('Order to call in: 1 first.'),
    removed_at: n(ts('When the contact was removed; empty while current')),
    created_at: ts('When the contact was added'),
  }).describe('Who to call if something happens to a person at work. Seen by the person, their manager and HR admins.'),
};
