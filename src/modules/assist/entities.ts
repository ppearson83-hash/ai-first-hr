import type { z } from 'zod';

/** Record types of the Assist module, one per table it adds. Merged into src/schema/entities.ts. */
export const entities: Record<string, z.ZodObject> = {};
