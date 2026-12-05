import { z } from 'zod';
import type { Ctx } from '../../core/command.ts';
import { CommandError, check, defineCommand, found } from '../../core/command.ts';
import { id, isoDate } from '../../schema/types.ts';
import { CALENDARS, WEEKDAYS, dayNames, eachDate, holidaysBetween, isoWeekday, loadCalendar, patternOf, ukStatutoryDays } from './calendar.ts';

const HR = ['hr_admin'];
const hrCheck = check('You are an HR admin', true, 'role hr_admin');

/** core.undo does not re-check a command's roles, so each undo here does. */
function requireHr(ctx: Ctx) {
  if (!ctx.session.roles.includes('hr_admin')) throw new CommandError('FORBIDDEN', 'only an HR admin can undo this');
}

async function calendarByCode(ctx: Ctx, code?: string) {
  const [cal] = await ctx.q.query<{ id: string; code: string; name: string }>(
    `select id, code, name from holiday_calendar where ($1::text is null and is_default) or code = upper($1::text) limit 1`, [code ?? null]);
  if (!cal) throw new CommandError('NOT_FOUND', code ? `holiday calendar ${code} not found` : 'no default holiday calendar yet; an HR admin can add one with holiday.use_calendar');
  return cal;
}

/** The person's job that overlaps the dates, or their current one. */
async function employmentOf(ctx: Ctx, personId: string, from: string, to: string) {
  const rows = await ctx.q.query<{ id: string; start_date: string; end_date: string | null; display_name: string }>(
    `select e.id, e.start_date::text, e.end_date::text, p.display_name from employment e join person p on p.id = e.person_id
      where e.person_id = $1 and e.rescinded_at is null and e.start_date <= $3::date and (e.end_date is null or e.end_date >= $2::date)
      order by e.start_date`, [personId, from, to]);
  if (rows.length === 0) throw new CommandError('NOT_FOUND', 'no job found for that person in those dates');
  if (rows.length > 1) throw new CommandError('AMBIGUOUS', 'that person has more than one job in those dates; this demo handles one');
  return rows[0];
}

export const useCalendar = defineCommand({
  id: 'holiday.use_calendar',
  module: 'time',
  title: 'Use a public holiday calendar',
  description:
    'Adds a published public holiday calendar to the organisation, such as the bank holidays of England and Wales, and makes it the default for every job without its own calendar (if there is no default yet). Leave is then never counted on those days. Adds only dates that are missing, so it is safe to run again when a new year is published. HR admins only. Undo removes the dates it added, and the calendar if it created it and no job uses it.',
  tier: 'self_service',
  roles: HR,
  input: z.object({
    region: z.enum(Object.keys(CALENDARS) as [string, ...string[]]).describe('Which published calendar: england_and_wales (UK first; more regions later).'),
  }),
  async plan(ctx, input) {
    const src = CALENDARS[input.region];
    const [existing] = await ctx.q.query<{ id: string }>('select id from holiday_calendar where code = $1', [src.code]);
    const have = existing
      ? new Set((await ctx.q.query<{ d: string }>('select holiday_date::text as d from holiday where calendar_id = $1', [existing.id])).map((r) => r.d))
      : new Set<string>();
    const missing = src.holidays.filter(([d]) => !have.has(d));
    if (existing && missing.length === 0) throw new CommandError('NOTHING_TO_DO', `${src.name} is already up to date`);
    const [def] = await ctx.q.query<{ name: string }>('select name from holiday_calendar where is_default');
    return {
      summary: `${existing ? 'Update' : 'Add'} ${src.name}: ${missing.length} holiday${missing.length === 1 ? '' : 's'}${!existing && !def ? ', as the default calendar' : ''}`,
      changes: [
        ...(existing ? [] : [{ entity: 'holiday_calendar', note: def ? `new; ${def.name} stays the default` : 'new, the default', after: { code: src.code, name: src.name } }]),
        ...missing.map(([d, name]) => ({ entity: 'holiday', note: 'new', after: { holiday_date: d, name } })),
      ],
      explanation: { summary: 'An HR admin may set the holiday calendar; leave is never counted on its days.', decision: 'Allowed', checks: [hrCheck, check('Dates as published for the region', true, `${src.holidays[0][0]} to ${src.holidays.at(-1)![0]}`)] },
      data: null,
    };
  },
  async apply(ctx, input) {
    const r = await loadCalendar(ctx.q, CALENDARS[input.region], true);
    return { event_type: 'holiday.calendar_loaded', subject_type: 'holiday_calendar', subject_id: r.calendar_id, payload: { created: r.created, added: r.added } };
  },
  undo: {
    description: 'Removes the holidays this added, and the calendar too if this created it and no job uses it.',
    async plan(ctx, event) {
      requireHr(ctx);
      const p = event.payload as { created: boolean; added: string[] };
      if (p.created) {
        const [used] = await ctx.q.query('select 1 from work_pattern where calendar_id = $1 limit 1', [event.subject_id]);
        if (used) throw new CommandError('IN_USE', 'a working pattern uses this calendar; change it first');
        const [others] = await ctx.q.query('select 1 from holiday where calendar_id = $1 and not (id = any($2::uuid[])) limit 1', [event.subject_id, p.added]);
        if (others) throw new CommandError('IN_USE', 'holidays were added to this calendar since; remove them first');
      }
      return {
        summary: `Remove ${p.added.length} holidays${p.created ? ' and the calendar' : ''}`,
        changes: [{ entity: 'holiday', note: `remove ${p.added.length}` }, ...(p.created ? [{ entity: 'holiday_calendar', id: event.subject_id, note: 'remove' }] : [])],
        explanation: { summary: 'Undo takes back exactly what was added. Requests already made keep their day counts.', decision: 'Allowed', checks: [hrCheck] },
        data: p,
      };
    },
    async apply(ctx, event, plan) {
      const p = plan.data as { created: boolean; added: string[] };
      await ctx.q.query('delete from holiday where id = any($1::uuid[])', [p.added]);
      if (p.created) await ctx.q.query('delete from holiday_calendar where id = $1', [event.subject_id]);
      return { event_type: 'holiday.calendar_unloaded', subject_type: 'holiday_calendar', subject_id: event.subject_id, payload: { reverses_event_id: event.id } };
    },
  },
});

export const addHoliday = defineCommand({
  id: 'holiday.add',
  module: 'time',
  title: 'Add a company holiday',
  description:
    'Adds one day off for everyone on a holiday calendar (the default one unless named), such as a company day on Christmas Eve. Leave is not counted on it from then on; requests already made keep their day counts. HR admins only. Undo removes it.',
  tier: 'self_service',
  roles: HR,
  input: z.object({
    date: isoDate('The day off'),
    name: z.string().trim().min(1).max(100).describe('What it is called, such as Company day.'),
    calendar_code: z.string().optional().describe('Calendar code; leave out for the default calendar.'),
  }),
  async plan(ctx, input) {
    const cal = await calendarByCode(ctx, input.calendar_code);
    const [dupe] = await ctx.q.query<{ name: string }>('select name from holiday where calendar_id = $1 and holiday_date = $2', [cal.id, input.date]);
    if (dupe) throw new CommandError('CONFLICT', `${input.date} is already ${dupe.name} on ${cal.name}`);
    const [{ n }] = await ctx.q.query<{ n: number }>(
      `select count(*)::int as n from leave_request where status in ('pending', 'approved') and $1::date between start_date and end_date`, [input.date]);
    return {
      summary: `Add ${input.name} on ${input.date} to ${cal.name}`,
      changes: [{ entity: 'holiday', note: 'new', after: { holiday_date: input.date, name: input.name } }],
      warnings: n > 0 ? [`${n} request${n === 1 ? '' : 's'} you can see already cover this day and keep their day count`] : undefined,
      explanation: { summary: 'An HR admin may add company holidays.', decision: 'Allowed', checks: [hrCheck, check('Not already a holiday', true, input.date)] },
      data: { calendar_id: cal.id },
    };
  },
  async apply(ctx, input, plan) {
    const [h] = await ctx.q.query<{ id: string }>('insert into holiday (calendar_id, holiday_date, name) values ($1, $2, $3) returning id',
      [(plan.data as { calendar_id: string }).calendar_id, input.date, input.name]);
    return { event_type: 'holiday.added', subject_type: 'holiday', subject_id: h.id, payload: { date: input.date, name: input.name } };
  },
  undo: {
    description: 'Removes the holiday.',
    async plan(ctx, event) {
      requireHr(ctx);
      found((await ctx.q.query('select 1 from holiday where id = $1', [event.subject_id]))[0], 'holiday');
      return {
        summary: `Remove ${String(event.payload.name)} on ${String(event.payload.date)}`,
        changes: [{ entity: 'holiday', id: event.subject_id, note: 'remove' }],
        explanation: { summary: 'Undo removes the holiday.', decision: 'Allowed', checks: [hrCheck] },
        data: null,
      };
    },
    async apply(ctx, event) {
      await ctx.q.query('delete from holiday where id = $1', [event.subject_id]);
      return { event_type: 'holiday.removed', subject_type: 'holiday', subject_id: event.subject_id, payload: { reverses_event_id: event.id } };
    },
  },
});

export const listHolidays = defineCommand({
  id: 'holiday.list',
  module: 'time',
  title: 'See the holidays',
  description: 'Lists the holidays of a year on a calendar: yours (or the default one) unless you name one. Anyone may look.',
  tier: 'query',
  input: z.object({
    year: z.number().int().min(2000).max(2100).optional().describe('Year; leave out for this year.'),
    calendar_code: z.string().optional().describe('Calendar code; leave out for your own calendar.'),
  }),
  async plan(ctx, input) {
    const year = input.year ?? Number(ctx.today.slice(0, 4));
    let cal: { id: string; name: string };
    if (input.calendar_code) cal = await calendarByCode(ctx, input.calendar_code);
    else {
      const [emp] = await ctx.q.query<{ id: string }>(
        `select id from employment where person_id = $1 and rescinded_at is null and (end_date is null or end_date >= $2::date) order by start_date limit 1`,
        [ctx.session.person_id, ctx.today]);
      const p = emp ? await patternOf(ctx.q, emp.id) : null;
      cal = p?.calendar_id ? { id: p.calendar_id, name: p.calendar! } : await calendarByCode(ctx);
    }
    const hols = await holidaysBetween(ctx.q, cal.id, `${year}-01-01`, `${year}-12-31`);
    const list = [...hols].sort().map(([date, name]) => ({ date, weekday: WEEKDAYS[isoWeekday(date) - 1], name }));
    return {
      summary: `${cal.name}, ${year}: ${list.length} holiday${list.length === 1 ? '' : 's'}`,
      changes: [],
      explanation: { summary: 'Holidays are shown to everyone in the organisation.', decision: 'Shown', checks: [check('Calendar', true, cal.name)] },
      data: { calendar: cal.name, year, holidays: list },
    };
  },
});

const weekday = z.enum(WEEKDAYS);

export const setWorkPattern = defineCommand({
  id: 'work_pattern.set',
  module: 'time',
  title: 'Set the days someone works',
  description:
    'Sets which weekdays a person\'s job is worked (for example mon, tue, wed for a three-day week) and, optionally, its holiday calendar. Leave requests are then counted only on those days, and the statutory minimum follows the days a week. HR admins only. Undo puts back the previous pattern.',
  tier: 'self_service',
  roles: HR,
  input: z.object({
    person_id: id('person'),
    weekdays: z.array(weekday).min(1).max(7).describe('Days worked: mon, tue, wed, thu, fri, sat, sun.'),
    calendar_code: z.string().optional().describe('Holiday calendar for this job; leave out to use the default.'),
  }),
  async plan(ctx, input) {
    const emp = await employmentOf(ctx, input.person_id, ctx.today, '9999-12-31');
    const days = [...new Set(input.weekdays.map((d) => WEEKDAYS.indexOf(d) + 1))].sort();
    const cal = input.calendar_code ? await calendarByCode(ctx, input.calendar_code) : null;
    const [before] = await ctx.q.query<{ weekdays: number[]; calendar_id: string | null }>(
      'select weekdays, calendar_id from work_pattern where employment_id = $1', [emp.id]);
    const current = await patternOf(ctx.q, emp.id);
    const calendarId = cal ? cal.id : (before?.calendar_id ?? null);
    return {
      summary: `${emp.display_name} works ${dayNames(days)} (${days.length} day${days.length === 1 ? '' : 's'} a week)${cal ? ` on ${cal.name}` : ''}`,
      changes: [
        { entity: 'work_pattern', field: 'weekdays', before: dayNames(current.weekdays), after: dayNames(days), note: before ? undefined : 'was the default, Monday to Friday' },
        ...(cal ? [{ entity: 'work_pattern', field: 'calendar', before: current.calendar ?? 'none', after: cal.name }] : []),
      ],
      warnings: [`Existing leave keeps its day counts; the yearly grant is not changed. See leave.entitlement for ${emp.display_name}'s statutory minimum.`],
      explanation: { summary: 'An HR admin may set working patterns.', decision: 'Allowed', checks: [hrCheck, check('Has a current or future job', true, emp.display_name)] },
      data: { employment_id: emp.id, weekdays: days, calendar_id: calendarId, before: before ? { weekdays: before.weekdays.map(Number), calendar_id: before.calendar_id } : null },
    };
  },
  async apply(ctx, input, plan) {
    const d = plan.data as { employment_id: string; weekdays: number[]; calendar_id: string | null; before: unknown };
    const [row] = await ctx.q.query<{ id: string }>(
      `insert into work_pattern (employment_id, weekdays, calendar_id) values ($1, $2::smallint[], $3)
       on conflict (tenant_id, employment_id) do update set weekdays = excluded.weekdays, calendar_id = excluded.calendar_id, updated_at = now()
       returning id`, [d.employment_id, d.weekdays, d.calendar_id]);
    return { event_type: 'work_pattern.set', subject_type: 'work_pattern', subject_id: row.id, subject_person_id: input.person_id, payload: { weekdays: d.weekdays, calendar_id: d.calendar_id, before: d.before } };
  },
  undo: {
    description: 'Puts back the pattern from before (or the default, Monday to Friday).',
    async plan(ctx, event) {
      requireHr(ctx);
      const row = found((await ctx.q.query<{ weekdays: number[]; calendar_id: string | null }>(
        'select weekdays, calendar_id from work_pattern where id = $1 for update', [event.subject_id]))[0], 'working pattern');
      const set = event.payload as { weekdays: number[]; calendar_id: string | null };
      if (dayNames(row.weekdays.map(Number)) !== dayNames(set.weekdays) || row.calendar_id !== set.calendar_id) {
        throw new CommandError('CONFLICT', 'the pattern was changed again since; undo the later change first');
      }
      const before = event.payload.before as { weekdays: number[]; calendar_id: string | null } | null;
      return {
        summary: `Put back ${before ? dayNames(before.weekdays) : 'the default, Monday to Friday'}`,
        changes: [{ entity: 'work_pattern', field: 'weekdays', before: dayNames(row.weekdays.map(Number)), after: before ? dayNames(before.weekdays) : 'default' }],
        explanation: { summary: 'Undo restores the previous pattern.', decision: 'Allowed', checks: [hrCheck] },
        data: before,
      };
    },
    async apply(ctx, event, plan) {
      const before = plan.data as { weekdays: number[]; calendar_id: string | null } | null;
      if (before) {
        await ctx.q.query('update work_pattern set weekdays = $2::smallint[], calendar_id = $3, updated_at = now() where id = $1', [event.subject_id, before.weekdays, before.calendar_id]);
      } else {
        await ctx.q.query('delete from work_pattern where id = $1', [event.subject_id]);
      }
      return { event_type: 'work_pattern.restored', subject_type: 'work_pattern', subject_id: event.subject_id, subject_person_id: event.subject_person_id, payload: { reverses_event_id: event.id } };
    },
  },
});

export const entitlement = defineCommand({
  id: 'leave.entitlement',
  module: 'time',
  title: 'Check holiday entitlement (UK)',
  description:
    'Works out a person\'s UK statutory minimum paid holiday for a leave year (5.6 weeks of the days they work, at most 28 days, pro rata if they joined or left during the year, rounded up to the nearest half day) and checks it against the days granted plus the bank holidays that fall on their working days. Granted days are the yearly grants on every leave plan (Demo Co has one, paid time off). Shows the working line by line. For yourself, or anyone if you are an HR admin. The leave year runs January to December.',
  tier: 'query',
  input: z.object({
    person_id: id('person; leave out for yourself').optional(),
    year: z.number().int().min(2000).max(2100).optional().describe('Leave year; leave out for this year.'),
  }),
  async plan(ctx, input) {
    const who = input.person_id ?? ctx.session.person_id;
    if (who !== ctx.session.person_id && !ctx.session.roles.includes('hr_admin')) {
      throw new CommandError('FORBIDDEN', 'you can see only your own entitlement');
    }
    const year = input.year ?? Number(ctx.today.slice(0, 4));
    const ys = `${year}-01-01`;
    const ye = `${year}-12-31`;
    const emp = await employmentOf(ctx, who, ys, ye);
    const from = emp.start_date > ys ? emp.start_date : ys;
    const to = emp.end_date && emp.end_date < ye ? emp.end_date : ye;
    const daysInYear = eachDate(ys, ye).length;
    const employed = eachDate(from, to).length;
    const fraction = employed / daysInYear;
    const pattern = await patternOf(ctx.q, emp.id);
    const perWeek = pattern.weekdays.length;
    const stat = ukStatutoryDays(perWeek, fraction);
    const [g] = await ctx.q.query<{ days: string }>(
      `select coalesce(sum(l.days), 0) as days from leave_ledger l
        where l.employment_id = $1 and l.effective_date between $2::date and $3::date
          and (l.entry_type = 'grant' or (l.entry_type = 'reversal' and exists (select 1 from leave_ledger o where o.id = l.reverses_line_id and o.entry_type = 'grant')))`,
      [emp.id, ys, ye]);
    const granted = Number(g.days);
    const hols = await holidaysBetween(ctx.q, pattern.calendar_id, from, to);
    const bankOnWorkdays = [...hols.keys()].filter((d) => pattern.weekdays.includes(isoWeekday(d))).length;
    const total = granted + bankOnWorkdays;
    const ok = total >= stat.due;
    const partYear = employed < daysInYear;
    const checks = [
      check('Days worked a week', true, `${perWeek} (${dayNames(pattern.weekdays)})${pattern.set ? '' : ', the default'}`),
      check('Statutory minimum for a full year', true, `5.6 x ${perWeek} = ${Math.round(5.6 * perWeek * 100) / 100}${5.6 * perWeek > 28 ? ', capped at 28' : ''} days`),
      check('Share of the leave year employed', true, partYear ? `${from} to ${to}: ${employed} of ${daysInYear} days, so ${stat.due} days (rounded up to a half day)` : 'the whole year'),
      check('Days granted this leave year', true, `${granted}`),
      check('Bank and company holidays on working days', true, `${bankOnWorkdays}${pattern.calendar ? ` (${pattern.calendar})` : ', no holiday calendar'}`),
      check('Granted plus holidays meet the minimum', ok, `${total} ${ok ? '>=' : '<'} ${stat.due}`),
    ];
    return {
      summary: `${emp.display_name}, ${year}: statutory minimum ${stat.due} days; has ${granted} granted + ${bankOnWorkdays} holidays = ${total}${ok ? '' : ` (short by ${Math.round((stat.due - total) * 100) / 100})`}`,
      changes: [],
      warnings: ok ? undefined : [`Below the UK statutory minimum by ${Math.round((stat.due - total) * 100) / 100} days. An HR admin should grant the difference.`],
      explanation: {
        summary: 'UK rule: 5.6 weeks of paid holiday a year, at most 28 days, pro rata for part of a year. Bank holidays may count towards it.',
        decision: ok ? 'Meets the statutory minimum' : 'Below the statutory minimum',
        checks,
      },
      data: { year, person: emp.display_name, days_per_week: perWeek, statutory_full_year: stat.full, statutory_due: stat.due, granted, holidays_on_working_days: bankOnWorkdays, total, meets_minimum: ok },
    };
  },
});
