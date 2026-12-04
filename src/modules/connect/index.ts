import { defineModule } from '../module.ts';

/** Lane: Connect. Owns migrations 0800 to 0899 and src/modules/connect/. See docs/MODULES.md. */
export const connect = defineModule({
  id: 'connect',
  title: 'Connect',
  summary: 'The map of how records relate, cached question paths that become plain automation, and reviewed new links.',
  migrations: [800, 899],
  commands: [],
});
