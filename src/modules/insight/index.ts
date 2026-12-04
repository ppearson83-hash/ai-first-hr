import { defineModule } from '../module.ts';

/** Lane: Insight. Owns migrations 0600 to 0699 and src/modules/insight/. See docs/MODULES.md. */
export const insight = defineModule({
  id: 'insight',
  title: 'Insight',
  summary: 'Talent and personality models each organisation chooses, pulse surveys and people analytics with privacy guards.',
  migrations: [600, 699],
  commands: [],
});
