// Every module's bundled migrations (Worker only: these import .sql text). test/modules.test.ts checks each file sits
// in its module's number range and that every file in db/migrations is bundled exactly once.
import { migrations as people } from './people/migrations.ts';
import { migrations as hiring } from './hiring/migrations.ts';
import { migrations as reward } from './reward/migrations.ts';
import { migrations as time } from './time/migrations.ts';
import { migrations as growth } from './growth/migrations.ts';
import { migrations as insight } from './insight/migrations.ts';
import { migrations as assist } from './assist/migrations.ts';
import { migrations as connect } from './connect/migrations.ts';

export const moduleMigrations = { people, hiring, reward, time, growth, insight, assist, connect };
