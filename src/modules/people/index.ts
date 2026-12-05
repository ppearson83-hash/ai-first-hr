import { defineModule } from '../module.ts';
import { hire } from '../../commands/employment.ts';
import { createUnit } from '../../commands/org.ts';
import { profileCommands } from './profile.ts';
import { leavingCommands } from './leaving.ts';
import { jobCommands } from './jobs.ts';
import { seedPeople } from './demo.ts';

/** Lane: People and organisation. Owns migrations 0100 to 0199 and src/modules/people/. See docs/MODULES.md. */
export const people = defineModule({
  id: 'people',
  title: 'People and organisation',
  summary: 'Personal details and emergency contacts, job changes, positions, leaving, and the organisation tree.',
  migrations: [100, 199],
  // Started in the foundation slice under src/commands/; this lane may move them here.
  commands: [createUnit, hire, ...profileCommands, ...jobCommands, ...leavingCommands],
  demoSeed: seedPeople,
});
