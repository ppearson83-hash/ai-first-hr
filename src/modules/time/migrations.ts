// The Time and absence module's migrations, bundled into the Worker. Import each db/migrations file in this module's range.
import type { Migration } from '../../db/apply.ts';
import m0400 from '../../../db/migrations/0400_holiday_and_work_pattern.sql';

export const migrations: Migration[] = [
  { name: '0400_holiday_and_work_pattern.sql', sql: m0400 },
];
