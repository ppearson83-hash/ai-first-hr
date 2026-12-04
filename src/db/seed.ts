import type { Db } from '../core/db.ts';
import { withClaims } from '../core/db.ts';
import { newToken, sha256Hex } from '../auth.ts';

export const LEAVE_AUTO_RULE = {
  checks: [
    { fact: 'days', op: '<=', value: 5, label: 'At most 5 working days' },
    { fact: 'balance_after', op: '>=', value: 0, label: 'Inside your balance' },
    { fact: 'overlaps', op: '==', value: 0, label: 'No overlap with other time off' },
  ],
  on_pass: 'approve',
  otherwise: 'route_to_manager',
};

/** The invented people every seeded organisation starts with. The demo page is written from this list too. */
export const SEED_PEOPLE = {
  admin: { name: 'Avery Admin', email: 'avery', roles: ['employee', 'hr_admin'], title: 'People Lead' },
  manager: { name: 'Morgan Manager', email: 'morgan', roles: ['employee'], title: 'Engineering Manager' },
  employee: { name: 'Emery Employee', email: 'emery', roles: ['employee'], title: 'Engineer' },
} as const;
export const SEED_TEAM = 'Engineering';
/** Name of the demo organisation the Worker creates. */
export const DEMO_NAME = 'Demo Co';
export const SEED_PLAN = { code: 'PTO', name: 'Paid time off', annual_days: 25 } as const;
export const SEED_RULE = { id: 'LEAVE-AUTO', title: 'Approve short time off inside the balance' } as const;

export interface SeededTenant {
  tenant_id: string;
  people: { admin: string; manager: string; employee: string };
  units: { company: string; team: string };
  employments: { admin: string; manager: string; employee: string };
  agent_id: string;
  tokens: { admin: string; manager: string; employee: string; agent: string };
}

/**
 * Creates an organisation with invented demo people: an HR admin, a manager and an employee, a PTO plan of 25 days,
 * rule LEAVE-AUTO and an assistant agent acting for the employee. Runs as the database owner; because row-level
 * security is forced, every insert still has to pass the tenant policy for the claims set here.
 */
export async function seedTenant(db: Db, name: string, slug: string, opts: { start?: string } = {}): Promise<SeededTenant> {
  const tenant_id = crypto.randomUUID();
  const start = opts.start ?? '2026-01-05';
  const domain = `${slug}.example`;
  return withClaims(db, { tenant_id }, async (q) => {
    await q.query('insert into tenant (id, name, slug) values ($1, $2, $3)', [tenant_id, name, slug]);
    const person = async (display: string, email: string, roles: string[]) =>
      (await q.query<{ id: string }>('insert into person (display_name, work_email, roles) values ($1, $2, $3) returning id', [display, `${email}@${domain}`, roles]))[0].id;
    const P = SEED_PEOPLE;
    const admin = await person(P.admin.name, P.admin.email, [...P.admin.roles]);
    const manager = await person(P.manager.name, P.manager.email, [...P.manager.roles]);
    const employee = await person(P.employee.name, P.employee.email, [...P.employee.roles]);
    const unit = async (n: string, parent: string | null, mgr: string) =>
      (await q.query<{ id: string }>('insert into org_unit (name, parent_id, manager_person_id) values ($1, $2, $3) returning id', [n, parent, mgr]))[0].id;
    const company = await unit(name, null, admin);
    const team = await unit(SEED_TEAM, company, manager);
    const job = async (p: string, u: string, title: string) =>
      (await q.query<{ id: string }>('insert into employment (person_id, org_unit_id, title, start_date) values ($1, $2, $3, $4) returning id', [p, u, title, start]))[0].id;
    const employments = {
      admin: await job(admin, company, P.admin.title),
      manager: await job(manager, company, P.manager.title),
      employee: await job(employee, team, P.employee.title),
    };
    const [{ id: plan }] = await q.query<{ id: string }>('insert into leave_plan (code, name, annual_days) values ($1, $2, $3) returning id', [SEED_PLAN.code, SEED_PLAN.name, SEED_PLAN.annual_days]);
    for (const [who, e] of [[admin, employments.admin], [manager, employments.manager], [employee, employments.employee]]) {
      await q.query(`insert into leave_ledger (employment_id, person_id, plan_id, entry_type, days, effective_date, note) values ($1, $2, $3, 'grant', $5, $4, 'yearly grant')`, [e, who, plan, start, SEED_PLAN.annual_days]);
    }
    await q.query(`insert into rule (id, version, title, definition) values ($2, 1, $3, $1::text::jsonb)`, [JSON.stringify(LEAVE_AUTO_RULE), SEED_RULE.id, SEED_RULE.title]);
    const [{ id: agent_id }] = await q.query<{ id: string }>(
      `insert into agent (name, owner_person_id, allowed_commands, daily_limit) values ('assistant', $1, '{*}', 100) returning id`, [employee],
    );
    const tokens = { admin: newToken(), manager: newToken(), employee: newToken(), agent: newToken() };
    const tok = async (t: string, p: string, a: string | null, label: string) =>
      q.query('insert into api_token (token_hash, tenant_id, person_id, agent_id, label) values ($1, $2, $3, $4, $5)', [await sha256Hex(t), tenant_id, p, a, label]);
    await tok(tokens.admin, admin, null, 'demo admin');
    await tok(tokens.manager, manager, null, 'demo manager');
    await tok(tokens.employee, employee, null, 'demo employee');
    await tok(tokens.agent, employee, agent_id, 'demo assistant for employee');
    return { tenant_id, people: { admin, manager, employee }, units: { company, team }, employments, agent_id, tokens };
  }, { asApp: false });
}
