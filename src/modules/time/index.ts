import { defineModule } from '../module.ts';
import { decideLeave, leaveBalance, requestLeave } from '../../commands/leave.ts';

/** Lane: Time and absence. Owns migrations 0400 to 0499 and src/modules/time/. See docs/MODULES.md. */
export const time = defineModule({
  id: 'time',
  title: 'Time and absence',
  summary: 'Leave plans and balances, accruals, holidays, leaves of absence and timesheets.',
  migrations: [400, 499],
  // Started in the foundation slice under src/commands/; this lane may move them here.
  commands: [requestLeave, decideLeave, leaveBalance],
});
