import { z } from 'zod';

const uuid = (d: string) => z.uuid().describe(d);
const date = (d: string) => z.string().describe(`${d} (YYYY-MM-DD).`);
const ts = (d: string) => z.string().describe(`${d} (timestamp).`);
const n = <T extends z.ZodTypeAny>(s: T) => s.nullable().describe(s.description ?? '');
const tenant = uuid('The organisation this row belongs to. Set by the server; never visible across organisations.');

/** Record types of the Time and absence module, one per table it adds. Merged into src/schema/entities.ts. */
export const entities: Record<string, z.ZodObject> = {
  holiday_calendar: z.object({
    tenant_id: tenant,
    id: uuid('Calendar id.'),
    code: z.string().describe('Short code, such as UK_ENG_WALES.'),
    name: z.string().describe('Calendar name.'),
    is_default: z.boolean().describe('Used for every job without its own calendar. At most one per organisation.'),
    created_at: ts('When created'),
  }).describe('A set of public or company holidays.'),
  holiday: z.object({
    tenant_id: tenant,
    id: uuid('Holiday id.'),
    calendar_id: uuid('Calendar the holiday is on.'),
    holiday_date: date('The day off'),
    name: z.string().describe('Name, such as Easter Monday.'),
    created_at: ts('When added'),
  }).describe('A day off for everyone on a calendar; leave is not counted on it.'),
  work_pattern: z.object({
    tenant_id: tenant,
    id: uuid('Pattern id.'),
    employment_id: uuid('Job the pattern belongs to.'),
    weekdays: z.array(z.number()).describe('Days worked, 1 Monday to 7 Sunday.'),
    calendar_id: n(uuid('Holiday calendar for this job; the default calendar if empty.')),
    created_at: ts('When set first'),
    updated_at: ts('When last changed'),
  }).describe('The weekdays a job is worked and its holiday calendar.'),
};
