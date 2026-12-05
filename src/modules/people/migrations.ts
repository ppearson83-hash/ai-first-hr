// The People and organisation module's migrations, bundled into the Worker. Import each db/migrations file in this module's range.
import type { Migration } from '../../db/apply.ts';
import m0100 from '../../../db/migrations/0100_personal_details.sql';

export const migrations: Migration[] = [
  { name: '0100_personal_details.sql', sql: m0100 },
];
