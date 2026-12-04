import type { Db } from '../core/db.ts';
import { withClaims } from '../core/db.ts';
import { modules } from '../modules/index.ts';
import type { DemoContext } from '../modules/module.ts';

/**
 * The rest of Demo Co, beyond the three people every seeded organisation starts with (src/db/seed.ts): departments,
 * managers and about thirty more invented people, so every module has someone to show its work on. Every name is
 * invented and alliterative on purpose (Riley Recruiter, Sasha Sales), so nobody mistakes it for real data.
 *
 * Idempotent and additive: it never changes or removes a row, it only adds what is missing (teams by name under their
 * parent, people by work email, one employment each, one yearly leave grant each). So it runs on every boot, and the
 * live demo grows when this list grows. Then each module's own demoSeed adds that module's demo data.
 */
export interface DemoPerson { name: string; email: string; title: string; roles?: string[]; start: string }
export interface DemoTeam { name: string; parent: string | null; manager: string; people: DemoPerson[] }

const p = (name: string, title: string, start: string, roles?: string[]): DemoPerson =>
  ({ name, email: name.split(' ')[0].toLowerCase(), title, start, ...(roles ? { roles } : {}) });

/** parent null = directly under the company. manager is a work email (before the @). */
export const DEMO_TEAMS: DemoTeam[] = [
  { name: 'People', parent: null, manager: 'avery', people: [
    p('Riley Recruiter', 'Talent Partner', '2022-03-07', ['recruiter']),
    p('Robin Reward', 'Reward Lead', '2021-09-06', ['reward_admin']),
    p('Pat Payroll', 'Payroll Specialist', '2023-01-09', ['payroll_admin']),
    p('Lee Learning', 'Learning Partner', '2024-04-02', ['learning_admin']),
    p('Ana Analyst', 'People Analyst', '2025-02-03', ['people_analyst']),
    p('Hollis Helpdesk', 'HR Advisor', '2024-10-07'),
  ] },
  { name: 'Engineering', parent: null, manager: 'morgan', people: [
    p('Devon Developer', 'Senior Engineer', '2020-06-01'),
    p('Quinn Quality', 'Quality Engineer', '2023-05-15'),
  ] },
  { name: 'Platform', parent: 'Engineering', manager: 'parker', people: [
    p('Parker Platform', 'Platform Lead', '2019-11-04'),
    p('Skyler Systems', 'Site Reliability Engineer', '2022-08-01'),
    p('Rowan Reliability', 'Infrastructure Engineer', '2025-06-02'),
  ] },
  { name: 'Apps', parent: 'Engineering', manager: 'alex', people: [
    p('Alex Apps', 'Apps Lead', '2021-01-11'),
    p('Taylor Typescript', 'Engineer', '2023-10-02'),
    p('Kai Kotlin', 'Mobile Engineer', '2024-07-01'),
    p('Nico Newstart', 'Graduate Engineer', '2026-12-14'),
  ] },
  { name: 'Product', parent: null, manager: 'peyton', people: [
    p('Peyton Product', 'Head of Product', '2020-02-03'),
    p('Drew Designer', 'Product Designer', '2022-11-07'),
    p('Reese Research', 'User Researcher', '2024-01-08'),
  ] },
  { name: 'Sales', parent: null, manager: 'sasha', people: [
    p('Sasha Sales', 'Head of Sales', '2019-05-06'),
    p('Blake Bids', 'Account Executive', '2022-02-14'),
    p('Cameron Closer', 'Account Executive', '2023-07-03'),
    p('Dana Deals', 'Sales Development Rep', '2025-09-01'),
  ] },
  { name: 'Customer Success', parent: null, manager: 'casey', people: [
    p('Casey Care', 'Customer Success Lead', '2020-10-05'),
    p('Harper Helper', 'Support Specialist', '2023-03-06'),
    p('Jesse Journey', 'Onboarding Specialist', '2024-09-02'),
  ] },
  { name: 'Finance', parent: null, manager: 'frankie', people: [
    p('Frankie Finance', 'Finance Lead', '2019-08-05'),
    p('Logan Ledger', 'Accountant', '2022-06-06'),
    p('Bailey Budget', 'FP&A Analyst', '2025-03-03'),
  ] },
  { name: 'Marketing', parent: null, manager: 'marlowe', people: [
    p('Marlowe Marketing', 'Head of Marketing', '2021-04-12'),
    p('Charlie Campaign', 'Campaign Manager', '2023-02-06'),
    p('Spencer Social', 'Content Lead', '2024-11-04'),
  ] },
];

const DEMO_LOCK = 7240002;

export async function ensureDemoOrg(db: Db, slug: string, today = new Date().toISOString().slice(0, 10)): Promise<void> {
  const [t] = await db.query<{ id: string }>('select id from tenant where slug = $1', [slug]);
  if (!t) return;
  const domain = `${slug}.example`;
  // Runs as the owner, which may bypass row-level security (superuser locally, BYPASSRLS on Neon), so every read
  // below names the tenant itself. Module demo seeds must do the same.
  await withClaims(db, { tenant_id: t.id }, async (q) => {
    await q.query('select pg_advisory_xact_lock($1)', [DEMO_LOCK]);
    const [company] = await q.query<{ id: string }>('select id from org_unit where tenant_id = $1 and parent_id is null and archived_at is null order by created_at limit 1', [t.id]);
    if (!company) return;
    const people = new Map<string, string>(
      (await q.query<{ work_email: string; id: string }>('select work_email, id from person where tenant_id = $1', [t.id])).map((r) => [r.work_email, r.id]),
    );
    const units = new Map<string, string>([['', company.id]]);
    for (const team of DEMO_TEAMS) {
      // People first, so a team's manager exists before the team names them.
      for (const who of team.people) {
        const email = `${who.email}@${domain}`;
        if (!people.has(email)) {
          const [row] = await q.query<{ id: string }>('insert into person (display_name, work_email, roles) values ($1, $2, $3) returning id',
            [who.name, email, ['employee', ...(who.roles ?? [])]]);
          people.set(email, row.id);
        }
      }
      const parent = units.get(team.parent ?? '') ?? company.id;
      const manager = people.get(`${team.manager}@${domain}`) ?? null;
      let [unit] = await q.query<{ id: string }>('select id from org_unit where tenant_id = $3 and parent_id = $1 and name = $2 and archived_at is null', [parent, team.name, t.id]);
      if (!unit) {
        [unit] = await q.query<{ id: string }>('insert into org_unit (name, parent_id, manager_person_id) values ($1, $2, $3) returning id', [team.name, parent, manager]);
      }
      units.set(team.name, unit.id);
      for (const who of team.people) {
        const pid = people.get(`${who.email}@${domain}`)!;
        await q.query(
          `insert into employment (person_id, org_unit_id, title, start_date)
           select $1, $2, $3, $4 where not exists (select 1 from employment where tenant_id = $5 and person_id = $1)`,
          [pid, unit.id, who.title, who.start, t.id]);
      }
    }
    // One yearly grant on the first plan for every employment that has no grant yet.
    await q.query(
      `insert into leave_ledger (employment_id, person_id, plan_id, entry_type, days, effective_date, note)
       select e.id, e.person_id, lp.id, 'grant', lp.annual_days, greatest(e.start_date, date_trunc('year', $1::date)::date), 'yearly grant'
         from employment e cross join lateral (select id, annual_days from leave_plan where tenant_id = $2 order by created_at limit 1) lp
        where e.tenant_id = $2 and e.end_date is null and e.rescinded_at is null
          and not exists (select 1 from leave_ledger l where l.tenant_id = $2 and l.employment_id = e.id and l.entry_type = 'grant')`,
      [today, t.id]);
    const demo: DemoContext = { tenant_id: t.id, people, today };
    for (const m of modules) if (m.demoSeed) await m.demoSeed(q, demo);
  }, { asApp: false });
}
