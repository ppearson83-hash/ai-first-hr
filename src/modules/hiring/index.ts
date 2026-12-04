import { defineModule } from '../module.ts';

/** Lane: Hiring and journeys. Owns migrations 0200 to 0299 and src/modules/hiring/. See docs/MODULES.md. */
export const hiring = defineModule({
  id: 'hiring',
  title: 'Hiring and journeys',
  summary: 'Requisitions, candidates, interviews and offers, then onboarding and offboarding journeys.',
  migrations: [200, 299],
  commands: [],
});
