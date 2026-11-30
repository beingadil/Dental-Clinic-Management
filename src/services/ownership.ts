/**
 * Who owns a clinic — including the DEFAULT OWNER.
 *
 * Not every clinic belongs to a partner. A clinic with no partner linked is the
 * practice's own, and every report has to be able to say so the same way it says
 * "these are Dr X's": the monthly statement and the daily sheet both filter by
 * person, and "the rest of them" is an ordinary answer to that question. Without
 * an owner row, unlinked clinics could only be reached through "All persons",
 * mixed in with everybody else's.
 *
 * The owner is SYNTHETIC and never stored: `lab.person_id = null` IS ownership by
 * the owner. Writing an owner id onto every unlinked clinic would create a second
 * source of truth that could disagree with the row, and un-linking a clinic
 * already returns it here.
 *
 * It lives beside `services/persons` rather than inside it because that module is
 * mocked wholesale in several suites — a mocked module cannot answer with the
 * owner, and an owner that disappears under test is an owner that can be broken
 * without a red test.
 */
import type { ClinicAssignment, Person } from './persons';

export const OWNER_PERSON_ID = '__owner__';
export const OWNER_PERSON_NAME = 'Owner (default)';

/** The owner as a Person, for callers that need one shape. Earns no commission. */
export const OWNER_PERSON: Person = {
  id: OWNER_PERSON_ID,
  name: OWNER_PERSON_NAME,
  commissionRate: 0,
  rateScope: 'person',
  createdAt: '',
  updatedAt: '',
};

export const isOwnerPersonId = (id?: string | null): boolean => id === OWNER_PERSON_ID;

/** The person a clinic belongs to, folding "no partner" into the owner. */
export const ownerIdForLab = (
  assignments: Record<string, ClinicAssignment>,
  labId: string
): string => assignments[labId]?.personId || OWNER_PERSON_ID;

/**
 * The clinics that belong to `personId` — a partner's linked ones, or the
 * owner's unlinked ones. One function, so the partner register, the monthly
 * statement and the daily sheet can never disagree about who owns what.
 */
export const clinicIdsForPerson = (
  labs: { id: string }[],
  assignments: Record<string, ClinicAssignment>,
  personId: string
): Set<string> =>
  new Set(
    labs
      .filter((lab) => ownerIdForLab(assignments, lab.id) === personId)
      .map((lab) => lab.id)
  );
