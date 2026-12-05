// Every module's record types, merged into src/schema/entities.ts. Pure Zod: no commands, so no import cycle.
import { entities as people } from './people/entities.ts';
import { entities as hiring } from './hiring/entities.ts';
import { entities as reward } from './reward/entities.ts';
import { entities as time } from './time/entities.ts';
import { entities as growth } from './growth/entities.ts';
import { entities as insight } from './insight/entities.ts';
import { entities as assist } from './assist/entities.ts';
import { entities as connect } from './connect/entities.ts';

export const moduleEntities = { people, hiring, reward, time, growth, insight, assist, connect };
