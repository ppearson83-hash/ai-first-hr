import type { StepInput } from './journey.ts';

/**
 * The default onboarding journey for an organisation employing people in the UK. Our own wording. Due days count from
 * the start date (negative is before it). UK duties it reflects: check the right to work before the first day, give
 * the written statement of employment particulars by day one, give payroll what it needs for the first pay, and
 * assess the new joiner for workplace pension auto-enrolment.
 */
export const UK_ONBOARDING: StepInput[] = [
  { assignee: 'hr', due_offset_days: -7, title: 'Check their right to work in the UK',
    detail: 'Check and copy the original documents, or use an online share code, before their first day. Keep the copy and the date you checked.' },
  { assignee: 'hr', due_offset_days: -3, title: 'Send the written statement of employment particulars',
    detail: 'Their contract or statement must reach them by their first day: pay, hours, holiday, notice, place of work and probation.' },
  { assignee: 'hr', due_offset_days: -3, title: 'Set them up in payroll',
    detail: 'Collect their P45 or a starter checklist, National Insurance number and bank details so the first pay is right.' },
  { assignee: 'manager', due_offset_days: -3, title: 'Plan their first week and name a buddy',
    detail: 'Who they meet, what they learn first, and one colleague to answer the small questions.' },
  { assignee: 'manager', due_offset_days: 0, title: 'Welcome them on their first day' },
  { assignee: 'new_joiner', due_offset_days: 0, title: 'Check your personal details',
    detail: 'Your legal and preferred name, pronouns, home address and personal contact details.',
    action: { command: 'profile.update' } },
  { assignee: 'new_joiner', due_offset_days: 0, title: 'Add an emergency contact', action: { command: 'emergency_contact.add' } },
  { assignee: 'new_joiner', due_offset_days: 3, title: 'Book any time off you already have planned',
    detail: 'Holidays you arranged before joining: request them now so your manager can plan around them.',
    action: { command: 'leave.request' } },
  { assignee: 'new_joiner', due_offset_days: 7, title: 'Read the handbook and the policies that apply to you' },
  { assignee: 'manager', due_offset_days: 30, title: 'Hold a one-month check-in',
    detail: 'How the first month went, what is unclear, and goals for the next two months.' },
  { assignee: 'hr', due_offset_days: 30, title: 'Assess them for workplace pension auto-enrolment',
    detail: 'Enrol them if they are eligible and write to them about it within six weeks of their start date.' },
  { assignee: 'manager', due_offset_days: 90, title: 'Hold the end-of-probation review',
    detail: 'Confirm the role, extend probation with clear reasons, or talk to HR.' },
];

/**
 * The default offboarding journey for an organisation employing people in the UK. Our own wording. Due days count from
 * the last day (negative is before it). UK duties it reflects: final pay includes holiday accrued but not taken in the
 * leave year, the leaver gets a P45, and the pension scheme is told they have left.
 */
export const UK_OFFBOARDING: StepInput[] = [
  { assignee: 'hr', due_offset_days: -14, title: 'Confirm the leaving date and notice in writing',
    detail: 'Write to them with their last day, notice period and what happens to holiday, pay and benefits.' },
  { assignee: 'manager', due_offset_days: -14, title: 'Agree a handover plan',
    detail: 'What they own, who picks each piece up, and what to write down before they go.' },
  { assignee: 'leaver', due_offset_days: -10, title: 'Check your holiday balance and book what is left',
    detail: 'Holiday you do not take is usually paid with your final pay; talk to your manager about using it.',
    action: { command: 'leave.balance' } },
  { assignee: 'leaver', due_offset_days: -7, title: 'Check your home address and personal email',
    detail: 'Your P45 and pension letters go to them after you leave.',
    action: { command: 'profile.update' } },
  { assignee: 'hr', due_offset_days: -7, title: 'Work out final pay, including holiday owed',
    detail: 'Pay for holiday accrued and not taken this leave year, any notice pay, and agreed deductions only.' },
  { assignee: 'manager', due_offset_days: -3, title: 'Hold an exit conversation',
    detail: 'Why they are leaving and what would have kept them; share themes with HR.' },
  { assignee: 'manager', due_offset_days: 0, title: 'Collect equipment and passes' },
  { assignee: 'hr', due_offset_days: 0, title: 'Close their system access on their last day' },
  { assignee: 'hr', due_offset_days: 7, title: 'Give them their P45',
    detail: 'With or soon after their final pay, showing pay and tax to their leaving date.' },
  { assignee: 'hr', due_offset_days: 7, title: 'Tell the pension scheme they have left' },
];
