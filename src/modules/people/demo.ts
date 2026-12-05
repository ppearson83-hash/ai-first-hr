import type { Queryable } from '../../core/db.ts';
import type { DemoContext } from '../module.ts';

/**
 * Invented personal details for a few Demo Co people, so "what's missing from my details?" has a good answer. Phone
 * numbers are in Ofcom's 07700 900xxx range set aside for drama, and postcodes use ZZ99, which is never a real area.
 * Nico Newstart (joining 2026-12-14) is left blank on purpose: their onboarding asks them to fill it in.
 */
const DETAILS: { who: string; d: Record<string, string>; contacts: { name: string; relationship: string; phone: string }[] }[] = [
  { who: 'emery', d: { legal_name: 'Emery Elaine Employee', preferred_name: 'Emery', pronouns: 'they/them', date_of_birth: '1994-04-18',
    personal_phone: '07700 900101', address_line1: '1 Example Row', town: 'Sampleton', postcode: 'ZZ99 1AA' },
    contacts: [{ name: 'Elliot Employee', relationship: 'sibling', phone: '07700 900102' }] },
  { who: 'morgan', d: { legal_name: 'Morgan Mae Manager', preferred_name: 'Morgan', pronouns: 'she/her', date_of_birth: '1986-09-02',
    personal_phone: '07700 900201', address_line1: '22 Fictional Lane', town: 'Mocksford', postcode: 'ZZ99 2BB' },
    contacts: [{ name: 'Marley Manager', relationship: 'partner', phone: '07700 900202' }, { name: 'Mo Manager', relationship: 'parent', phone: '07700 900203' }] },
  { who: 'avery', d: { legal_name: 'Avery Ann Admin', personal_phone: '07700 900301' }, contacts: [] },
];

export async function seedPeople(q: Queryable, demo: DemoContext): Promise<void> {
  for (const { who, d, contacts } of DETAILS) {
    const pid = [...demo.people].find(([email]) => email.startsWith(`${who}@`))?.[1];
    if (!pid) continue;
    const fields = Object.keys(d);
    await q.query(
      `insert into personal_details (tenant_id, person_id, ${fields.join(', ')})
       select $1, $2, ${fields.map((_, i) => `$${i + 3}`).join(', ')}
        where not exists (select 1 from personal_details where tenant_id = $1 and person_id = $2)`,
      [demo.tenant_id, pid, ...fields.map((f) => d[f])]);
    for (const [i, c] of contacts.entries()) {
      await q.query(
        `insert into emergency_contact (tenant_id, person_id, name, relationship, phone, priority)
         select $1, $2, $3, $4, $5, $6
          where not exists (select 1 from emergency_contact where tenant_id = $1 and person_id = $2 and name = $3)`,
        [demo.tenant_id, pid, c.name, c.relationship, c.phone, i + 1]);
    }
  }
}
