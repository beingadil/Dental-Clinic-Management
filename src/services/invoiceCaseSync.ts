import type { Invoice } from '../types';

/**
 * Which invoices are a COPY of a case's procedure, and may follow a case edit.
 *
 * An invoice stores its product twice: a name (`case_type_name`) and, when it
 * has one, an identity (`case_type_id`). The app's only writer at issuance is
 * `addCase`, which copies both from the case — so a name difference on an
 * invoice whose identity is absent or equal to the case's is a stale snapshot,
 * and correcting it is safe.
 *
 * An invoice that names a DIFFERENT identity was not copied from this case: it
 * was deliberately billed for that product. It must not be rewritten, or the
 * ledger's "Check procedure" warning — the one signal that the bill and the
 * case genuinely disagree — would be erased. Same rule as migration 035, kept
 * in one place so the runtime path and the repair cannot drift apart.
 */
export const invoicesCopiedFromCase = (
  invoices: Invoice[],
  caseId: string,
  previousCaseTypeId?: string,
): Invoice[] =>
  invoices.filter(
    (inv) =>
      inv.case_id === caseId &&
      (!inv.case_type_id || inv.case_type_id === previousCaseTypeId),
  );
