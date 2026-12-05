// The Hiring and journeys module's migrations, bundled into the Worker. Import each db/migrations file in this module's range.
import type { Migration } from '../../db/apply.ts';
import m0200 from '../../../db/migrations/0200_journey.sql';
import m0201 from '../../../db/migrations/0201_offer.sql';
import m0202 from '../../../db/migrations/0202_journey_profile_actions.sql';
import m0203 from '../../../db/migrations/0203_offboarding.sql';

export const migrations: Migration[] = [
  { name: '0200_journey.sql', sql: m0200 },
  { name: '0201_offer.sql', sql: m0201 },
  { name: '0202_journey_profile_actions.sql', sql: m0202 },
  { name: '0203_offboarding.sql', sql: m0203 },
];
