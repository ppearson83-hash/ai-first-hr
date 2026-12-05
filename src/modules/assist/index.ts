import { defineModule } from '../module.ts';

/** Lane: Assist. Owns migrations 0700 to 0799 and src/modules/assist/. See docs/MODULES.md. */
export const assist = defineModule({
  id: 'assist',
  title: 'Assist',
  summary: 'The ambient layer: flows that compose commands across modules, nudges, HR cases and policy answers.',
  migrations: [700, 799],
  commands: [],
});
