// The People and organisation module's migrations, bundled into the Worker. Import each db/migrations file in this module's range.
import type { Migration } from '../../db/apply.ts';
import m0100 from '../../../db/migrations/0100_personal_details.sql';
import m0101 from '../../../db/migrations/0101_employment_end.sql';

export const migrations: Migration[] = [
  { name: '0100_personal_details.sql', sql: m0100 },
  { name: '0101_employment_end.sql', sql: m0101 },
];
