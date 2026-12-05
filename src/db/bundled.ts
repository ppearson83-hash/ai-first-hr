// The migrations, bundled into the Worker as text. test/deploy.test.ts fails if this list and db/migrations differ.
import type { Migration } from './apply.ts';
import m0001 from '../../db/migrations/0001_core.sql';
import m0002 from '../../db/migrations/0002_leave.sql';
import m0003 from '../../db/migrations/0003_app_role_membership.sql';
import m0004 from '../../db/migrations/0004_token_expiry.sql';
import m0005 from '../../db/migrations/0005_task.sql';
import { moduleMigrations } from '../modules/migrations.ts';

/** Core migrations (0001 to 0099). Modules bundle their own in src/modules/<id>/migrations.ts. */
export const coreMigrations: Migration[] = [
  { name: '0001_core.sql', sql: m0001 },
  { name: '0002_leave.sql', sql: m0002 },
  { name: '0003_app_role_membership.sql', sql: m0003 },
  { name: '0004_token_expiry.sql', sql: m0004 },
  { name: '0005_task.sql', sql: m0005 },
];

export const bundledMigrations: Migration[] = [...coreMigrations, ...Object.values(moduleMigrations).flat()];
