import type { Ctx } from '../../core/command.ts';
import type { Queryable } from '../../core/db.ts';

/**
 * Public holiday calendars the module ships with. UK first: the bank holidays of England and Wales, as published
 * by the government (GOV.UK) and the royal proclamations, including substitute days when a holiday falls at a
 * weekend. Extend a year at a time; an organisation adds company days with holiday.add.
 */
export interface CalendarSource { code: string; name: string; holidays: [date: string, name: string][] }

export const CALENDARS: Record<string, CalendarSource> = {
  england_and_wales: {
    code: 'UK_ENG_WALES',
    name: 'Bank holidays, England and Wales',
    holidays: [
      ['2026-01-01', "New Year's Day"],
      ['2026-04-03', 'Good Friday'],
      ['2026-04-06', 'Easter Monday'],
      ['2026-05-04', 'Early May bank holiday'],
      ['2026-05-25', 'Spring bank holiday'],
      ['2026-08-31', 'Summer bank holiday'],
      ['2026-12-25', 'Christmas Day'],
      ['2026-12-28', 'Boxing Day (substitute day)'],
      ['2027-01-01', "New Year's Day"],
      ['2027-03-26', 'Good Friday'],
      ['2027-03-29', 'Easter Monday'],
      ['2027-05-03', 'Early May bank holiday'],
      ['2027-05-31', 'Spring bank holiday'],
      ['2027-08-30', 'Summer bank holiday'],
      ['2027-12-27', 'Christmas Day (substitute day)'],
      ['2027-12-28', 'Boxing Day (substitute day)'],
    ],
  },
};

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export const FULL_WEEK = [1, 2, 3, 4, 5];

/** ISO weekday, 1 Monday to 7 Sunday, of a YYYY-MM-DD date. */
export function isoWeekday(d: string): number {
  return ((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
}

export function eachDate(start: string, end: string): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (d <= last) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

export const dayNames = (days: number[]) => days.map((d) => WEEKDAYS[d - 1]).join(', ');

export interface Pattern { weekdays: number[]; calendar_id: string | null; calendar: string | null; set: boolean }

/** The job's working days and holiday calendar: its own pattern, else Monday to Friday on the default calendar. */
export async function patternOf(q: Queryable, employmentId: string): Promise<Pattern> {
  const [own] = await q.query<{ weekdays: number[]; calendar_id: string | null }>(
    'select weekdays, calendar_id from work_pattern where employment_id = $1', [employmentId]);
  const [cal] = await q.query<{ id: string; name: string }>(
    `select id, name from holiday_calendar where ($1::uuid is null and is_default) or id = $1::uuid limit 1`, [own?.calendar_id ?? null]);
  return {
    weekdays: (own?.weekdays ?? FULL_WEEK).map(Number).sort(),
    calendar_id: cal?.id ?? null,
    calendar: cal?.name ?? null,
    set: Boolean(own),
  };
}

export async function holidaysBetween(q: Queryable, calendarId: string | null, start: string, end: string) {
  if (!calendarId) return new Map<string, string>();
  const rows = await q.query<{ d: string; name: string }>(
    `select holiday_date::text as d, name from holiday where calendar_id = $1 and holiday_date between $2::date and $3::date`,
    [calendarId, start, end]);
  return new Map(rows.map((r) => [r.d, r.name]));
}

export interface DayCount {
  days: number;
  pattern: Pattern;
  /** Days in the range that were not counted, and why. */
  skipped: { date: string; reason: string }[];
}

/** Counts the days of leave a range costs: only the job's working days, never a holiday on its calendar. */
export async function countLeaveDays(ctx: Ctx, employmentId: string, start: string, end: string): Promise<DayCount> {
  const pattern = await patternOf(ctx.q, employmentId);
  const hols = await holidaysBetween(ctx.q, pattern.calendar_id, start, end);
  let days = 0;
  const skipped: DayCount['skipped'] = [];
  for (const d of eachDate(start, end)) {
    const wd = isoWeekday(d);
    if (!pattern.weekdays.includes(wd)) continue; // weekends and other non-working days are not listed one by one
    const h = hols.get(d);
    if (h) skipped.push({ date: d, reason: h });
    else days++;
  }
  return { days, pattern, skipped };
}

/** Adds a shipped calendar's holidays to the organisation (safe for the owner too: it names the tenant); returns the calendar and the ids of the rows it added. */
export async function loadCalendar(q: Queryable, src: CalendarSource, makeDefault: boolean) {
  let [cal] = await q.query<{ id: string; is_default: boolean }>('select id, is_default from holiday_calendar where tenant_id = app_tenant_id() and code = $1', [src.code]);
  let created = false;
  if (!cal) {
    [cal] = await q.query<{ id: string; is_default: boolean }>(
      `insert into holiday_calendar (code, name, is_default)
       values ($1, $2, $3 and not exists (select 1 from holiday_calendar where tenant_id = app_tenant_id() and is_default)) returning id, is_default`,
      [src.code, src.name, makeDefault]);
    created = true;
  }
  const added: string[] = [];
  for (const [d, name] of src.holidays) {
    const [h] = await q.query<{ id: string }>(
      `insert into holiday (calendar_id, holiday_date, name) values ($1, $2, $3)
       on conflict (tenant_id, calendar_id, holiday_date) do nothing returning id`, [cal.id, d, name]);
    if (h) added.push(h.id);
  }
  return { calendar_id: cal.id, created, is_default: cal.is_default, added };
}

/**
 * UK statutory paid holiday: 5.6 weeks of the days a person works each week, at most 28 days, pro rata for a part of
 * the leave year, rounded up to the nearest half day. Bank holidays may count towards it.
 */
export function ukStatutoryDays(daysPerWeek: number, fractionOfYear = 1): { full: number; due: number } {
  const full = Math.min(28, Math.round(5.6 * daysPerWeek * 100) / 100);
  const due = Math.min(full, Math.ceil(Math.round(full * fractionOfYear * 2 * 1e6) / 1e6) / 2);
  return { full, due };
}
