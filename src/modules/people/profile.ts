import { z } from 'zod';
import { CommandError, check, defineCommand, found, type Check, type Ctx, type Plan } from '../../core/command.ts';
import { id, isoDate } from '../../schema/types.ts';

/**
 * Personal details and emergency contacts: what a new joiner fills in during onboarding (the Hiring lane's journey
 * points its "add your details" task at profile.update and emergency_contact.add) and keeps up to date after.
 * UK first: a UK postcode is checked and normalised, and the details HR needs from a UK joiner are listed as missing
 * until given. Each person edits their own; an HR admin may edit anyone's.
 */

/** The fields a person keeps on their details, in the order they are shown. */
export const DETAIL_FIELDS = [
  'legal_name', 'preferred_name', 'pronouns', 'date_of_birth', 'personal_email', 'personal_phone',
  'address_line1', 'address_line2', 'town', 'postcode', 'country',
] as const;
type Field = (typeof DETAIL_FIELDS)[number];
type Details = Record<Field, string | null>;

const LABEL: Record<Field, string> = {
  legal_name: 'legal name', preferred_name: 'preferred name', pronouns: 'pronouns', date_of_birth: 'date of birth',
  personal_email: 'personal email', personal_phone: 'personal phone', address_line1: 'address line 1',
  address_line2: 'address line 2', town: 'town or city', postcode: 'postcode', country: 'country',
};

/** What HR needs from a UK joiner before their first payday (payroll, pension and the emergency call list). */
const UK_REQUIRED: Field[] = ['legal_name', 'date_of_birth', 'personal_phone', 'address_line1', 'town', 'postcode'];

const PHONE_SHAPE = /^\+?[0-9 ()-]{7,20}$/;
/** Digits, spaces, brackets and dashes, an optional leading +, and at least 7 digits. */
const phone = () => z.string().trim().refine((s) => PHONE_SHAPE.test(s) && s.replace(/\D/g, '').length >= 7,
  'a phone number: at least 7 digits, with spaces, brackets and dashes, optionally starting with +');
/** Lower-cases the domain of an email address and keeps the local part as given. */
const tidyEmail = (e: string) => { const at = e.lastIndexOf('@'); return e.slice(0, at) + e.slice(at).toLowerCase(); };
/** UK postcode shape (outward code, space, inward code), including the invented ZZ99 used in demos. Special cases
 * such as GIR 0AA and BFPO numbers are not accepted yet. */
const UK_POSTCODE = /^([A-Z]{1,2}[0-9][A-Z0-9]?) ?([0-9][A-Z]{2})$/;

export function normalisePostcode(raw: string, country: string): string {
  if (country !== 'GB') return raw.trim();
  const m = UK_POSTCODE.exec(raw.trim().toUpperCase().replace(/\s+/g, ' '));
  if (!m) throw new CommandError('INVALID', `${raw} is not a UK postcode (such as SW1A 1AA)`);
  return `${m[1]} ${m[2]}`;
}

/** Whole years between a date of birth and today. */
export function ageOn(dob: string, today: string): number {
  const [y, m, d] = dob.split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}

/** No control characters (newlines, tabs) in names and address lines. */
const PLAIN = /^[^\p{Cc}]*$/u;
const text = (max: number, what: string) => z.string().trim().min(1).max(max).regex(PLAIN, 'no line breaks or control characters').nullable().optional().describe(`${what}. Leave out to keep it; null clears it.`);
const forPerson = id('person; leave out for yourself (HR admins may name anyone)').optional();

interface Target { person_id: string; display_name: string; self: boolean }

/** The person a command is for: yourself, or anyone if you are an HR admin. */
async function target(ctx: Ctx, person_id: string | undefined, verb: string): Promise<Target & { check: Check }> {
  const pid = person_id ?? ctx.session.person_id;
  const self = pid === ctx.session.person_id;
  const hr = ctx.session.roles.includes('hr_admin');
  if (!self && !hr) throw new CommandError('FORBIDDEN', `only the person or an HR admin can ${verb}`);
  const p = found((await ctx.q.query<{ display_name: string }>('select display_name from person where id = $1', [pid]))[0], 'person');
  return {
    person_id: pid, display_name: p.display_name, self,
    check: check(self ? 'They are your own details' : 'You are an HR admin', true, self ? 'self' : 'role hr_admin'),
  };
}

const SELECT_DETAILS = `select id, ${DETAIL_FIELDS.map((f) => (f === 'date_of_birth' ? 'date_of_birth::text' : f)).join(', ')}, updated_at::text
  from personal_details where person_id = $1`;

interface ContactRow { id: string; name: string; relationship: string; phone: string; email: string | null; priority: number }

export const viewProfile = defineCommand({
  id: 'profile.view',
  module: 'people',
  title: 'See personal details',
  description:
    "Shows a person's personal details (legal and preferred name, pronouns, date of birth, personal contact, home address) and emergency contacts, and lists what is still missing for a UK employee. You see your own; an HR admin sees anyone's; a manager sees only the emergency contacts of their team.",
  tier: 'query',
  input: z.object({ person_id: id('person; leave out for yourself').optional() }),
  async plan(ctx, input): Promise<Plan<Record<string, unknown>>> {
    const pid = input.person_id ?? ctx.session.person_id;
    const p = found((await ctx.q.query<{ display_name: string }>('select display_name from person where id = $1', [pid]))[0], 'person');
    const self = pid === ctx.session.person_id;
    const hr = ctx.session.roles.includes('hr_admin');
    const [{ manages }] = await ctx.q.query<{ manages: boolean }>('select people_is_manager_of($1) as manages', [pid]);
    if (!self && !hr && !manages) throw new CommandError('FORBIDDEN', `only ${p.display_name}, their manager or an HR admin can see this`);
    const contacts = await ctx.q.query<ContactRow>(
      `select id, name, relationship, phone, email, priority from emergency_contact
        where person_id = $1 and removed_at is null order by priority, created_at`, [pid]);
    if (!self && !hr) {
      return {
        summary: `${contacts.length} emergency contact${contacts.length === 1 ? '' : 's'} for ${p.display_name}`,
        changes: [],
        explanation: { summary: 'A manager sees the emergency contacts of their team, not their other personal details.', decision: 'Shown', checks: [check('You manage their team', true, 'manager')] },
        data: { person: p.display_name, emergency_contacts: contacts },
      };
    }
    const [row] = await ctx.q.query<Details & { id: string; updated_at: string }>(SELECT_DETAILS, [pid]);
    const details = row ?? null;
    // UK first: what a UK employee needs. Other countries get their own list later; until then, no UK postcode.
    const required = (details?.country ?? 'GB') === 'GB' ? UK_REQUIRED : UK_REQUIRED.filter((f) => f !== 'postcode');
    const missing = required.filter((f) => !details?.[f]).map((f) => LABEL[f]);
    if (!contacts.length) missing.push('an emergency contact');
    return {
      summary: missing.length ? `${p.display_name}: ${missing.length} detail${missing.length === 1 ? '' : 's'} missing (${missing.join(', ')})` : `${p.display_name}: details complete`,
      changes: [],
      explanation: {
        summary: self ? 'You see your own details.' : 'An HR admin sees anyone\'s details.',
        decision: 'Shown',
        checks: [check(self ? 'They are your own details' : 'You are an HR admin', true, self ? 'self' : 'role hr_admin')],
      },
      data: { person: p.display_name, details, emergency_contacts: contacts, missing, complete: missing.length === 0 },
    };
  },
});

const detailInput = z.object({
  person_id: forPerson,
  legal_name: text(200, 'Full legal name, as on a passport or payroll'),
  preferred_name: text(100, 'Name to be called by, if different'),
  pronouns: text(40, 'Pronouns, such as she/her, he/him or they/them'),
  date_of_birth: isoDate('Date of birth').nullable().optional().describe('Date of birth (YYYY-MM-DD). Leave out to keep it; null clears it.'),
  personal_email: z.email().max(200).nullable().optional().describe('Personal (not work) email. Leave out to keep it; null clears it.'),
  personal_phone: phone().nullable().optional()
    .describe('Personal phone number. Leave out to keep it; null clears it.'),
  address_line1: text(200, 'First line of home address'),
  address_line2: text(200, 'Second line of home address'),
  town: text(100, 'Town or city'),
  postcode: z.string().trim().min(2).max(12).nullable().optional().describe('Postcode; a UK postcode is checked and written in its standard form. Leave out to keep it; null clears it.'),
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'two-letter country code such as GB').optional().describe('Two-letter country code of the home address, such as GB. Defaults to GB.'),
});

interface UpdateData { person_id: string; existed: boolean; before: Partial<Details>; after: Partial<Details> }

export const updateProfile = defineCommand({
  id: 'profile.update',
  module: 'people',
  title: 'Update personal details',
  description:
    'Sets or clears your personal details: legal and preferred name, pronouns, date of birth, personal email and phone, home address. Only the fields you give change. A UK postcode is checked and normalised. An HR admin may update anyone\'s. Undo puts the old values back if nobody has changed them since.',
  tier: 'self_service',
  input: detailInput,
  async plan(ctx, input) {
    const t = await target(ctx, input.person_id, "update someone's personal details");
    const [row] = await ctx.q.query<Details & { id: string }>(`${SELECT_DETAILS} for update`, [t.person_id]);
    const current: Details = Object.fromEntries(DETAIL_FIELDS.map((f) => [f, row?.[f] ?? (f === 'country' ? 'GB' : null)])) as Details;
    const country = input.country ?? current.country ?? 'GB';
    const wanted: Partial<Details> = {};
    for (const f of DETAIL_FIELDS) {
      const v = (input as Record<string, unknown>)[f];
      if (v !== undefined) wanted[f] = v as string | null;
    }
    if (wanted.personal_email) wanted.personal_email = tidyEmail(wanted.personal_email);
    // A new country re-checks the postcode already held.
    const postcode = wanted.postcode !== undefined ? wanted.postcode : input.country && input.country !== current.country ? current.postcode : undefined;
    if (postcode) wanted.postcode = normalisePostcode(postcode, country);
    const checks = [t.check];
    const warnings: string[] = [];
    if (wanted.date_of_birth) {
      const age = ageOn(wanted.date_of_birth, ctx.today);
      if (age < 13 || age > 100) throw new CommandError('INVALID', `a date of birth of ${wanted.date_of_birth} makes them ${age}; check the year`);
      if (age < 16) warnings.push(`They are ${age}: in the UK, under-16s may only work limited part-time hours`);
      checks.push(check('Date of birth is plausible', true, 'age between 13 and 100'));
    }
    if (postcode) checks.push(check(country === 'GB' ? 'UK postcode is valid' : 'Postcode given', true, 'standard form'));
    const before: Partial<Details> = {};
    const after: Partial<Details> = {};
    for (const [f, v] of Object.entries(wanted) as [Field, string | null][]) {
      if (current[f] === v) continue;
      before[f] = current[f];
      after[f] = v;
    }
    if (!Object.keys(after).length) throw new CommandError('NO_CHANGE', `${t.display_name}'s details already say that`);
    return {
      summary: `Update ${t.self ? 'your' : `${t.display_name}'s`} ${Object.keys(after).map((f) => LABEL[f as Field]).join(', ')}`,
      changes: Object.keys(after).map((f) => ({ entity: 'personal_details', id: row?.id, field: f, before: before[f as Field], after: after[f as Field] })),
      explanation: { summary: 'A person may keep their own details; an HR admin may keep anyone\'s.', decision: 'Allowed', checks },
      warnings,
      data: { person_id: t.person_id, existed: Boolean(row), before, after } satisfies UpdateData,
    };
  },
  async apply(ctx, _input, plan) {
    const d = plan.data as UpdateData;
    const fields = Object.keys(d.after) as Field[];
    const values = fields.map((f) => d.after[f]);
    const [row] = d.existed
      ? await ctx.q.query<{ id: string }>(
        `update personal_details set ${fields.map((f, i) => `${f} = $${i + 2}`).join(', ')}, updated_at = now() where person_id = $1 returning id`,
        [d.person_id, ...values])
      : await ctx.q.query<{ id: string }>(
        `insert into personal_details (person_id, ${fields.join(', ')}) values ($1, ${fields.map((_, i) => `$${i + 2}`).join(', ')}) returning id`,
        [d.person_id, ...values]);
    // The replaced values go in the lane's own change table, under the same row security, so the payload keeps only
    // field names. (The runner still records the command's input on the event; redacting that is a core change.)
    const [change] = await ctx.q.query<{ id: string }>(
      `insert into personal_details_change (person_id, fields, before, after) values ($1, $2, $3::text::jsonb, $4::text::jsonb) returning id`,
      [d.person_id, fields, JSON.stringify(d.before), JSON.stringify(d.after)]);
    return {
      event_type: 'profile.updated', subject_type: 'personal_details', subject_id: row.id, subject_person_id: d.person_id,
      payload: { fields, change_id: change.id },
    };
  },
  undo: {
    description: 'Puts back the values the update replaced, if nobody has changed those fields since. When the update created the details, undo clears them again.',
    async plan(ctx, event) {
      const change = found((await ctx.q.query<{ before: Partial<Details>; after: Partial<Details> }>(
        'select before, after from personal_details_change where id = $1', [event.payload.change_id]))[0], 'change');
      const row = found((await ctx.q.query<Details & { id: string }>(
        `select id, ${DETAIL_FIELDS.map((f) => (f === 'date_of_birth' ? 'date_of_birth::text' : f)).join(', ')} from personal_details where id = $1 for update`,
        [event.subject_id]))[0], 'personal details');
      // Only known columns ever reach the SQL below, whatever the stored row says.
      const fields = DETAIL_FIELDS.filter((f) => f in change.after);
      const moved = fields.filter((f) => row[f] !== change.after[f]);
      if (moved.length) throw new CommandError('CHANGED_SINCE', `${moved.map((f) => LABEL[f]).join(', ')} changed since; update them directly instead`);
      const before = Object.fromEntries(fields.map((f) => [f, change.before[f] ?? (f === 'country' ? 'GB' : null)])) as Partial<Details>;
      return {
        summary: `Put back the previous ${fields.map((f) => LABEL[f]).join(', ')}`,
        changes: fields.map((f) => ({ entity: 'personal_details', id: row.id, field: f, before: change.after[f], after: before[f] })),
        explanation: { summary: 'Undoing an update restores the values it replaced.', decision: 'Allowed', checks: [check('Unchanged since', true, fields.join(', '))] },
        data: before,
      };
    },
    async apply(ctx, event, plan) {
      const before = plan.data as Partial<Details>;
      const fields = DETAIL_FIELDS.filter((f) => f in before);
      await ctx.q.query(
        `update personal_details set ${fields.map((f, i) => `${f} = $${i + 2}`).join(', ')}, updated_at = now() where id = $1`,
        [event.subject_id, ...fields.map((f) => before[f])]);
      return { event_type: 'profile.updated.undone', subject_type: 'personal_details', subject_id: event.subject_id, subject_person_id: event.subject_person_id, payload: { fields } };
    },
  },
});

export const addEmergencyContact = defineCommand({
  id: 'emergency_contact.add',
  module: 'people',
  title: 'Add an emergency contact',
  description:
    'Adds someone to call if something happens to you at work, with their relationship to you and a phone number. Priority 1 is called first; leave it out to add them after the others. Contacts with the same priority are called in the order they were added. To change a contact, remove it and add it again. Your manager and HR admins can see your emergency contacts. Undo removes the contact.',
  tier: 'self_service',
  input: z.object({
    person_id: forPerson,
    name: z.string().trim().min(1).max(200).regex(PLAIN, 'no line breaks or control characters').describe('Their name.'),
    relationship: z.string().trim().min(1).max(60).regex(PLAIN, 'no line breaks or control characters').describe('How they are related to you, such as partner, parent or friend.'),
    phone: phone().describe('Phone number to call.'),
    email: z.string().trim().pipe(z.email().max(200)).optional().describe('Email address, if useful.'),
    priority: z.number().int().min(1).max(9).optional().describe('Order to call them in: 1 first. Defaults to after the existing contacts.'),
  }),
  async plan(ctx, input) {
    const t = await target(ctx, input.person_id, "add someone's emergency contact");
    // One add at a time per person, so two at once cannot pass the limit of 5 together.
    await ctx.q.query('select pg_advisory_xact_lock(hashtext($1))', [`emergency_contact:${t.person_id}`]);
    const live = await ctx.q.query<{ priority: number }>('select priority from emergency_contact where person_id = $1 and removed_at is null', [t.person_id]);
    if (live.length >= 5) throw new CommandError('LIMIT', `${t.display_name} already has 5 emergency contacts; remove one first`);
    const priority = input.priority ?? Math.min(9, Math.max(0, ...live.map((c) => c.priority)) + 1);
    return {
      summary: `Add ${input.name} (${input.relationship}) as ${t.self ? 'your' : `${t.display_name}'s`} emergency contact, priority ${priority}`,
      changes: [{ entity: 'emergency_contact', note: 'new contact', after: { name: input.name, relationship: input.relationship, phone: input.phone, priority } }],
      explanation: { summary: 'A person keeps their own emergency contacts; an HR admin may keep anyone\'s.', decision: 'Allowed', checks: [t.check, check('Fewer than 5 contacts', true, `${live.length} now`)] },
      data: { person_id: t.person_id, priority },
    };
  },
  async apply(ctx, input, plan) {
    const d = plan.data as { person_id: string; priority: number };
    const [row] = await ctx.q.query<{ id: string }>(
      `insert into emergency_contact (person_id, name, relationship, phone, email, priority) values ($1, $2, $3, $4, $5, $6) returning id`,
      [d.person_id, input.name, input.relationship, input.phone, input.email ? tidyEmail(input.email) : null, d.priority]);
    return { event_type: 'emergency_contact.added', subject_type: 'emergency_contact', subject_id: row.id, subject_person_id: d.person_id, payload: { priority: d.priority } };
  },
  undo: {
    description: 'Removes the contact that was added.',
    plan: (ctx, event) => planRemoval(ctx, event.subject_id, 'Undoing an add removes the contact.'),
    async apply(ctx, event) {
      await setRemoved(ctx, event.subject_id, true);
      return { event_type: 'emergency_contact.added.undone', subject_type: 'emergency_contact', subject_id: event.subject_id, subject_person_id: event.subject_person_id };
    },
  },
});

async function planRemoval(ctx: Ctx, contact_id: string, why: string) {
  // Read first, without a lock: a manager can read a contact but a row lock needs the update policy, which would hide
  // it, so they get a clear FORBIDDEN rather than NOT_FOUND. Then lock for everyone allowed.
  const seen = found((await ctx.q.query<{ person_id: string }>('select person_id from emergency_contact where id = $1', [contact_id]))[0], 'emergency contact');
  if (seen.person_id !== ctx.session.person_id && !ctx.session.roles.includes('hr_admin')) {
    throw new CommandError('FORBIDDEN', 'only the person or an HR admin can remove an emergency contact');
  }
  const c = found((await ctx.q.query<ContactRow & { person_id: string; removed_at: string | null }>(
    'select id, person_id, name, relationship, removed_at from emergency_contact where id = $1 for update', [contact_id]))[0], 'emergency contact');
  if (c.removed_at) throw new CommandError('ALREADY_REMOVED', `${c.name} is already removed`);
  return {
    summary: `Remove ${c.name} (${c.relationship}) as an emergency contact`,
    changes: [{ entity: 'emergency_contact', id: c.id, field: 'removed_at', before: null, after: 'now' }],
    explanation: { summary: why, decision: 'Allowed', checks: [check('Contact is current', true, c.name)] },
    data: c.person_id,
  };
}

async function setRemoved(ctx: Ctx, contact_id: string, removed: boolean) {
  const done = await ctx.q.query(
    `update emergency_contact set removed_at = ${removed ? 'now()' : 'null'} where id = $1 and removed_at is ${removed ? '' : 'not '}null returning id`, [contact_id]);
  if (!done.length) throw new CommandError('CONFLICT', 'the contact was changed by someone else first');
}

export const removeEmergencyContact = defineCommand({
  id: 'emergency_contact.remove',
  module: 'people',
  title: 'Remove an emergency contact',
  description: 'Takes someone off your emergency contacts. An HR admin may remove anyone\'s. Undo puts them back.',
  tier: 'self_service',
  input: z.object({ contact_id: id('emergency contact') }),
  plan: (ctx, input) => planRemoval(ctx, input.contact_id, 'A person keeps their own emergency contacts; an HR admin may keep anyone\'s.'),
  async apply(ctx, input, plan) {
    await setRemoved(ctx, input.contact_id, true);
    return { event_type: 'emergency_contact.removed', subject_type: 'emergency_contact', subject_id: input.contact_id, subject_person_id: plan.data as string };
  },
  undo: {
    description: 'Puts the contact back, if they are still removed and the person has fewer than 5.',
    async plan(ctx, event) {
      const c = found((await ctx.q.query<{ name: string; person_id: string; removed_at: string | null }>(
        'select name, person_id, removed_at from emergency_contact where id = $1 for update', [event.subject_id]))[0], 'emergency contact');
      if (!c.removed_at) throw new CommandError('ALREADY_UNDONE', `${c.name} is already a contact`);
      await ctx.q.query('select pg_advisory_xact_lock(hashtext($1))', [`emergency_contact:${c.person_id}`]);
      const [{ n }] = await ctx.q.query<{ n: number }>('select count(*)::int as n from emergency_contact where person_id = $1 and removed_at is null', [c.person_id]);
      if (n >= 5) throw new CommandError('LIMIT', 'they already have 5 emergency contacts; remove one first');
      return {
        summary: `Put ${c.name} back as an emergency contact`,
        changes: [{ entity: 'emergency_contact', id: event.subject_id, field: 'removed_at', before: c.removed_at, after: null }],
        explanation: { summary: 'Undoing a removal restores the contact.', decision: 'Allowed', checks: [check('Fewer than 5 contacts', true, `${n} now`)] },
        data: null,
      };
    },
    async apply(ctx, event) {
      await setRemoved(ctx, event.subject_id, false);
      return { event_type: 'emergency_contact.removed.undone', subject_type: 'emergency_contact', subject_id: event.subject_id, subject_person_id: event.subject_person_id };
    },
  },
});

export const profileCommands = [viewProfile, updateProfile, addEmergencyContact, removeEmergencyContact];
