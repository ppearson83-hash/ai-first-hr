import { defineModule, type DemoContext } from '../module.ts';
import type { Queryable } from '../../core/db.ts';
import { decideLeave, leaveBalance } from '../../commands/leave.ts';
import { requestLeave } from './leave.ts';
import { addHoliday, entitlement, listHolidays, setWorkPattern, useCalendar } from './commands.ts';
import { CALENDARS, loadCalendar } from './calendar.ts';

/** Invented part-time patterns for Demo Co, by work email before the @. */
const DEMO_PATTERNS: [who: string, weekdays: number[]][] = [
  ['reese', [1, 2, 3]], // Reese Research, three days a week
  ['hollis', [2, 3, 4, 5]], // Hollis Helpdesk, four days a week
];

/**
 * Demo Co works to UK rules: the England and Wales bank holidays are its default calendar, Christmas Eve 2026 is a
 * company day, and two people work part time. Idempotent and additive; runs as the owner, so it names the tenant.
 */
async function demoSeed(q: Queryable, demo: DemoContext) {
  const cal = await loadCalendar(q, CALENDARS.england_and_wales, true);
  await q.query(
    `insert into holiday (calendar_id, holiday_date, name) values ($1, '2026-12-24', 'Christmas Eve (company day)')
     on conflict (tenant_id, calendar_id, holiday_date) do nothing`, [cal.calendar_id]);
  for (const [who, weekdays] of DEMO_PATTERNS) {
    await q.query(
      `insert into work_pattern (employment_id, weekdays)
       select e.id, $3::smallint[] from employment e join person p on p.id = e.person_id
        where e.tenant_id = $1 and p.tenant_id = $1 and p.work_email like $2 || '@%' and e.rescinded_at is null
       on conflict (tenant_id, employment_id) do nothing`, [demo.tenant_id, who, weekdays]);
  }
}

/** Lane: Time and absence. Owns migrations 0400 to 0499 and src/modules/time/. See docs/MODULES.md. */
export const time = defineModule({
  id: 'time',
  title: 'Time and absence',
  summary: 'Time off counted on the days people work, UK bank holidays and statutory holiday checks; later accruals, leaves of absence and timesheets.',
  migrations: [400, 499],
  // leave.decide and leave.balance still live in src/commands/leave.ts (foundation slice); leave.request is this
  // module's own version, which counts working patterns and holidays.
  commands: [requestLeave, decideLeave, leaveBalance, entitlement, listHolidays, useCalendar, addHoliday, setWorkPattern],
  demoSeed,
});
