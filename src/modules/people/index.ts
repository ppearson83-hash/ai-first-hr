import { defineModule } from '../module.ts';
import { hire } from '../../commands/employment.ts';
import { createUnit } from '../../commands/org.ts';

/** Lane: People and organisation. Owns migrations 0100 to 0199 and src/modules/people/. See docs/MODULES.md. */
export const people = defineModule({
  id: 'people',
  title: 'People and organisation',
  summary: 'Personal data, job changes, positions, leaving, and the organisation tree.',
  migrations: [100, 199],
  // Started in the foundation slice under src/commands/; this lane may move them here.
  commands: [createUnit, hire],
});
