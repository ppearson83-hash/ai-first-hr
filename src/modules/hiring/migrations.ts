// The Hiring and journeys module's migrations, bundled into the Worker. Import each db/migrations file in this module's range.
import type { Migration } from '../../db/apply.ts';
import m0200 from '../../../db/migrations/0200_journey.sql';
import m0201 from '../../../db/migrations/0201_offer.sql';

export const migrations: Migration[] = [
  { name: '0200_journey.sql', sql: m0200 },
  { name: '0201_offer.sql', sql: m0201 },
];
