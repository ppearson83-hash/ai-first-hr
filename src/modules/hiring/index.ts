import { defineModule } from '../module.ts';
import type { Queryable } from '../../core/db.ts';
import type { DemoContext } from '../module.ts';
import { journeyCommands, onboardOnHire } from './journey.ts';
import { hireOnAccept, offerCommands } from './offer.ts';
import { UK_ONBOARDING } from './uk.ts';

/** Gives Demo Co the UK onboarding journey, with Avery Admin as the HR contact. Once: a journey HR retired stays retired. */
async function demoSeed(q: Queryable, demo: DemoContext) {
  const avery = [...demo.people].find(([email]) => email.startsWith('avery@'))?.[1];
  if (!avery) return;
  const [live] = await q.query(
    `select 1 from journey_template where tenant_id = $1 and kind = 'onboarding'`, [demo.tenant_id],
  );
  if (live) return;
  const [t] = await q.query<{ id: string }>(
    `insert into journey_template (tenant_id, kind, name, hr_contact_person_id) values ($1, 'onboarding', 'UK onboarding', $2) returning id`,
    [demo.tenant_id, avery],
  );
  for (const [i, s] of UK_ONBOARDING.entries()) {
    await q.query(
      `insert into journey_step (tenant_id, template_id, position, title, detail, assignee, due_offset_days, action)
       values ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb)`,
      [demo.tenant_id, t.id, i + 1, s.title, s.detail ?? null, s.assignee, s.due_offset_days, s.action ? JSON.stringify(s.action) : null],
    );
  }
}

/** Lane: Hiring and journeys. Owns migrations 0200 to 0299 and src/modules/hiring/. See docs/MODULES.md. */
export const hiring = defineModule({
  id: 'hiring',
  title: 'Hiring and journeys',
  summary: 'Requisitions, candidates, interviews and offers, then onboarding and offboarding journeys.',
  migrations: [200, 299],
  commands: [...offerCommands, ...journeyCommands],
  reactions: [onboardOnHire, hireOnAccept],
  demoSeed,
});
