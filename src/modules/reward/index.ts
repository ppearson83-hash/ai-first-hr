import { defineModule } from '../module.ts';

/** Lane: Reward. Owns migrations 0300 to 0399 and src/modules/reward/. See docs/MODULES.md. */
export const reward = defineModule({
  id: 'reward',
  title: 'Reward',
  summary: 'Pay grades and changes, merit and bonus cycles, benefits enrolment and the payroll export.',
  migrations: [300, 399],
  commands: [],
});
