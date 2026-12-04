import { defineModule } from '../module.ts';

/** Lane: Growth. Owns migrations 0500 to 0599 and src/modules/growth/. See docs/MODULES.md. */
export const growth = defineModule({
  id: 'growth',
  title: 'Growth',
  summary: 'Goals, check-ins, reviews, 360 feedback, recognition, skills, learning and succession.',
  migrations: [500, 599],
  commands: [],
});
