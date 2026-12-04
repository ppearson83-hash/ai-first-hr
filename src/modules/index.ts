// The modules (lanes) that plug into the platform. Each lane adds itself here once, in the platform PR; after that a
// lane changes only its own folder. Order is the order of describe and of the MCP surfaces list.
import { people } from './people/index.ts';
import { hiring } from './hiring/index.ts';
import { reward } from './reward/index.ts';
import { time } from './time/index.ts';
import { growth } from './growth/index.ts';
import { insight } from './insight/index.ts';
import { assist } from './assist/index.ts';
import { connect } from './connect/index.ts';
import type { ModuleDef } from './module.ts';

export const modules: ModuleDef[] = [people, hiring, reward, time, growth, insight, assist, connect];
