import React, { useState } from 'react';
import { useAppAuth, useAppData, useAppToast } from '../../context/AppContext';
import {
  loadAssignments,
  loadPersons,
  newPersonId,
  saveAssignments,
  savePersons,
  type ClinicAssignment,
  type Person,
  type PersonRateScope,
} from '../../services/persons';
import { isOwnerPersonId, OWNER_PERSON_ID, OWNER_PERSON_NAME } from '../../services/ownership';
import { canPost } from '../../services/permissions';
import { commissionPayoutsRepo } from '../../db/repos';
import { ConfirmDialog, Field, GlassSelect, Modal, SaveBar, StatusChip } from '../common/ui';
import { Building2, Link2, Pencil, Plus, Search, Trash2, UserRound } from 'lucide-react';

/**
 * Partners — who owns which clinic, and what they earn for it.
 *
 * WHAT THIS TAB IS FOR
 * Everything on the Commission statement is decided here: a clinic's partner and
 * that partner's rate. So this is not a contact book with a checkbox list
 * attached; it is the ownership register, and it is edited as one thing —
 * assignments are a draft you can see, change several times and then save or
 * discard, not a write per click.
 *
 * WHY PER-CLINIC OWNERSHIP
 * One clinic, one partner. Commission divides no clinic: every rupee a clinic is
 * billed or pays has exactly one owner, so no statement can add up to two
 * partners' claims on the same cash. Moving a clinic from one partner to another
 * is a deliberate reassignment, shown as such.
 *
 * RATE MODEL
 * A partner has one default rate. If they negotiate per clinic instead, their
 * scope is "per clinic" and each assigned clinic carries its own override; the
 * default still applies to any clinic without one, so an unset override is never
 * read as 0%.
 *
 * NOTHING IS AUTO-OWNED
 * The register must never imply ownership. Clinics with no partner are counted,
 * not listed: a clinic belongs to nobody until somebody deliberately links it,
 * so opening this tab can never make an owner look like they own every clinic
 * in the database.
 */
export const PartnersTab: React.FC = () => {
  const { user } = useAppAuth();
  const { labs } = useAppData();
  const { showToast } = useAppToast();
  /* Ownership and rates decide what a partner is paid, so they are a write
     action, not a report read. The page-level gate only asks for reports:view
     (which the read-only Audit Checker role holds); this decides whether the
     register can be edited. */
  const canEdit = canPost(user, 'clinic:edit');
  const [persons, setPersons] = useState<Person[]>(() => loadPersons());
  const [saved, setSaved] = useState<Record<string, ClinicAssignment>>(() => loadAssignments());
  const [draft, setDraft] = useState<Record<string, ClinicAssignment>>(() => loadAssignments());
  const [search, setSearch] = useState('');
  const [editor, setEditor] = useState<{ open: boolean; person: Person | null } | null>(null);
  const [form, setForm] = useState<Person>(blankPerson());
  const [formError, setFormError] = useState<string | null>(null);
  const [assignFor, setAssignFor] = useState<string | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [showOtherClinics, setShowOtherClinics] = useState(false);
  const [clinicSearch, setClinicSearch] = useState('');
  const [linkForm, setLinkForm] = useState<{ labId: string; personId: string }>({ labId: '', personId: '' });
  const [deleteTarget, setDeleteTarget] = useState<Person | null>(null);

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);

  const ownerOf = (labId: string): Person | null => {
    const id = draft[labId]?.personId;
    return id ? persons.find((p) => p.id === id) ?? null : null;
  };

  const clinicsOf = (personId: string) => labs.filter((lab) => draft[lab.id]?.personId === personId);

  const unassigned = labs.filter((lab) => !draft[lab.id]?.personId);

  const filteredPersons = persons.filter((person) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    if (person.name.toLowerCase().includes(q)) return true;
    if ((person.contact || '').toLowerCase().includes(q)) return true;
    return clinicsOf(person.id).some((lab) => lab.name.toLowerCase().includes(q));
  });

  const rateLabel = (person: Person) =>
    person.rateScope === 'clinic' ? 'per clinic' : `${person.commissionRate}%`;

  // ── editor
  const openCreate = () => {
    setForm(blankPerson());
    setFormError(null);
    setEditor({ open: true, person: null });
  };

  const openEdit = (person: Person) => {
    setForm({ ...person });
    setFormError(null);
    setEditor({ open: true, person });
  };

  const commitPerson = () => {
    const name = form.name.trim();
    if (!name) {
      setFormError('A partner needs a name — it is the heading of their commission statement.');
      return;
    }
    if (persons.some((p) => p.id !== form.id && p.name.trim().toLowerCase() === name.toLowerCase())) {
      setFormError('Another partner already uses that name.');
      return;
    }
    const rate = Number(form.commissionRate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      setFormError('Commission rate must be between 0 and 100%.');
      return;
    }
    const next: Person = {
      ...form,
      name,
      contact: form.contact?.trim() || undefined,
      commissionRate: rate,
      updatedAt: new Date().toISOString(),
    };
    const list = persons.some((p) => p.id === next.id)
      ? persons.map((p) => (p.id === next.id ? next : p))
      : [...persons, next];
    if (!savePersons(list, user?.name)) {
      setFormError('Could not save the partner - the database rejected the change.');
      return;
    }
    setPersons(list);
    setEditor(null);
  };

  const deletePerson = (person: Person) => {
    /* A payout row is the record of money handed over. Deleting the partner
       would cascade it away, so it has to be reopened (typed UNDO) first. */
    if (hasPayouts(person.id)) {
      showToast('This partner has recorded payouts. Reopen them first - they are the record of money paid.', 'error');
      setDeleteTarget(null);
      return;
    }
    const nextPersons = persons.filter((p) => p.id !== person.id);
    if (!savePersons(nextPersons, user?.name)) {
      showToast('Could not delete the partner - the database rejected the change.', 'error');
      return;
    }
    setPersons(nextPersons);
    const nextDraft = { ...draft };
    for (const labId of Object.keys(nextDraft)) {
      if (nextDraft[labId]?.personId === person.id) nextDraft[labId] = { personId: null };
    }
    setDraft(nextDraft);
    setSaved(nextDraft);
    if (!saveAssignments(nextDraft, user?.name)) {
      showToast('The partner was deleted but its clinics could not be released.', 'error');
    }
    setDeleteTarget(null);
    if (assignFor === person.id) setAssignFor(null);
  };

  // ── assignments (draft)
  const assign = (labId: string, personId: string | null) => {
    if (!canEdit) return;
    const current = draft[labId] ?? { personId: null };
    if (current.personId === personId) return;
    setDraft({
      ...draft,
      [labId]: {
        personId,
        // A rate override belongs to the assignment it was set for.
        rateOverride: current.personId === personId ? current.rateOverride ?? null : null,
      },
    });
  };

  const setOverride = (labId: string, value: string) => {
    if (!canEdit) return;
    const current = draft[labId] ?? { personId: null };
    setDraft({
      ...draft,
      [labId]: { ...current, rateOverride: value === '' ? null : Math.max(0, Math.min(100, Number(value))) },
    });
  };

  const saveDraft = () => {
    if (!saveAssignments(draft, user?.name)) {
      showToast('Could not save the clinic assignments - the database rejected the change.', 'error');
      return;
    }
    setSaved(draft);
  };

  const discardDraft = () => setDraft(saved);

  /**
   * Link one clinic to one owner: an explicit act, not a listing of everyone.
   *
   * The OWNER is a valid target. A clinic with no partner already belongs to the
   * owner, but a clinic taken from a partner has to come back somehow — and
   * "link it to the owner" is that act, written as `person_id = null` so the row
   * stays the single source of truth for who owns what.
   */
  const linkClinic = () => {
    if (!linkValid || !canEdit) return;
    const next = {
      ...draft,
      [linkForm.labId]: {
        personId: isOwnerPersonId(linkForm.personId) ? null : linkForm.personId,
        rateOverride: null,
      },
    };
    if (!saveAssignments(next, user?.name)) {
      showToast('Could not link the clinic - the database rejected the change.', 'error');
      return;
    }
    setDraft(next);
    setSaved(next);
    setLinkOpen(false);
    setLinkForm({ labId: '', personId: '' });
  };

  /* The target decides the list. A partner may take a clinic that belongs to
     nobody; the OWNER may take one back from a partner — so the owner's list is
     every clinic, each labelled with the partner it would be taken from. */
  const linkTargetIsOwner = isOwnerPersonId(linkForm.personId);
  const linkableClinics = linkTargetIsOwner ? labs : unassigned;
  /* A clinic picked for one target is not silently kept when the target changes
     the list it came from — the Link button simply stays inert until the pair
     being linked is one this dialog actually offers. */
  const linkValid =
    !!linkForm.labId &&
    !!linkForm.personId &&
    linkableClinics.some((lab) => lab.id === linkForm.labId);

  const assignmentModalPerson = assignFor ? persons.find((p) => p.id === assignFor) ?? null : null;

  /* Only this partner's clinics and the free ones are offered by default: a
     list that opens on every clinic in the database reads as a claim on all of
     them. Clinics owned elsewhere stay behind a count, and moving one is still
     possible once the operator asks for it. */
  const otherOwnedCount = assignmentModalPerson
    ? labs.filter((lab) => {
        const ownerId = draft[lab.id]?.personId;
        return !!ownerId && ownerId !== assignmentModalPerson.id;
      }).length
    : 0;
  const assignmentClinics = assignmentModalPerson
    ? labs.filter((lab) => {
        if (showOtherClinics) return true;
        const ownerId = draft[lab.id]?.personId;
        return !ownerId || ownerId === assignmentModalPerson.id;
      })
    : [];
  const assignmentClinicsFiltered = assignmentClinics.filter((lab) =>
    lab.name.toLowerCase().includes(clinicSearch.trim().toLowerCase())
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[17px] font-bold tracking-[-0.015em] text-ds-ink">Partners &amp; clinic ownership</h2>
          <p className="mt-1 max-w-[70ch] text-xs leading-relaxed text-ds-muted">
            Every clinic belongs to one partner. That pairing — and the rate beside it — is what the Commission
            statement pays on collected money.
          </p>
        </div>
        <button type="button" onClick={openCreate} disabled={!canEdit} className="ds-glass-pill text-xs font-bold disabled:opacity-50 disabled:cursor-not-allowed">
          <Plus className="h-3.5 w-3.5" aria-hidden />
          New partner
        </button>
      </div>

      <dl className="ds-daystrip grid grid-cols-3">
        <div className="ds-daystrip-cell">
          <dt>Partners</dt>
          <dd className="ds-num">{persons.length}</dd>
        </div>
        <div className="ds-daystrip-cell">
          <dt>Clinics linked</dt>
          <dd className="ds-num">{labs.length - unassigned.length}</dd>
        </div>
        <div className="ds-daystrip-cell">
          <dt>With the owner</dt>
          <dd className="ds-num">{unassigned.length}</dd>
        </div>
      </dl>

      <div className="flex flex-wrap items-center gap-2">
        <label className="relative min-w-[220px] flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ds-muted" aria-hidden />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search partner, contact or clinic"
            aria-label="Search partners"
            className="ds-input w-full pl-9 text-xs"
          />
        </label>
        {dirty && <StatusChip tone="due">Unsaved assignment changes</StatusChip>}
      </div>

      {/* Partner rows */}
      <div className="ds-plane overflow-hidden">
        {persons.length === 0 ? (
          <div className="px-5 py-10 text-center">
            <UserRound className="mx-auto h-6 w-6 text-ds-muted" aria-hidden />
            <p className="mt-2 text-sm font-semibold text-ds-ink">No partners yet</p>
            <p className="mx-auto mt-1 max-w-[46ch] text-xs text-ds-muted">
              Add the people who own clinics. Until a clinic has a partner, its billing is reported but earns no
              commission.
            </p>
            <button type="button" onClick={openCreate} className="ds-glass-pill mt-4 text-xs font-bold">
              <Plus className="h-3.5 w-3.5" aria-hidden />
              Add the first partner
            </button>
          </div>
        ) : filteredPersons.length === 0 ? (
          <p className="px-5 py-6 text-xs text-ds-muted">No partner matches “{search}”.</p>
        ) : (
          <ul className="divide-y divide-ds-line">
            {filteredPersons.map((person) => {
              const clinics = clinicsOf(person.id);
              return (
                <li key={person.id} className="flex flex-wrap items-start gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-bold text-ds-ink">{person.name}</span>
                      <StatusChip tone={person.rateScope === 'clinic' ? 'neutral' : 'progress'}>
                        {rateLabel(person)}
                      </StatusChip>
                      {clinics.length === 0 && <StatusChip tone="due">No clinics</StatusChip>}
                    </div>
                    <p className="mt-0.5 text-[11px] text-ds-muted">
                      {person.contact || 'No contact recorded'}
                      {clinics.length > 0 && (
                        <>
                          {' · '}
                          {clinics.length} clinic{clinics.length === 1 ? '' : 's'}:{' '}
                          <span className="text-ds-body">{clinics.slice(0, 3).map((l) => l.name).join(', ')}</span>
                          {clinics.length > 3 && <span className="text-ds-muted"> +{clinics.length - 3}</span>}
                        </>
                      )}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button type="button" onClick={() => setAssignFor(person.id)} disabled={!canEdit} className="ds-glass-pill text-[11px] disabled:opacity-50 disabled:cursor-not-allowed">
                      <Building2 className="h-3.5 w-3.5" aria-hidden />
                      Clinics
                    </button>
                    <button
                      type="button"
                      onClick={() => openEdit(person)}
                      disabled={!canEdit}
                      className="p-1.5 rounded-lg text-ds-muted hover:bg-ds-sunken hover:text-ds-ink cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      aria-label={`Edit ${person.name}`}
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(person)}
                      disabled={!canEdit}
                      className="p-1.5 rounded-lg text-ds-risk-ink hover:bg-ds-risk-soft cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      aria-label={`Delete ${person.name}`}
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* The DEFAULT OWNER's row.
          A clinic with no partner is the practice's own — that is a real owner in
          the reports, not an absence of one. The row stays on screen even when it
          is empty, because a clinic can only be handed back to the owner from this
          dialog: hiding the entry point once every clinic is linked would make the
          move impossible from the one screen that records ownership. */}
      <div className="ds-plane flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0">
            <p className="text-[13px] font-bold text-ds-ink">
              {unassigned.length > 0
                ? `${unassigned.length} clinic${unassigned.length === 1 ? '' : 's'} not linked to a partner`
                : 'Every clinic is linked to a partner'}
            </p>
            <p className="mt-0.5 text-[11px] text-ds-muted">
              They belong to {OWNER_PERSON_NAME} — the practice itself. Their billing is still reported; it earns no
              commission until a partner is linked, and the reports can show the owner&rsquo;s clinics on their own.
            </p>
            {unassigned.length > 0 && (
              <p className="mt-0.5 text-[11px] text-ds-body">
                {unassigned.slice(0, 3).map((lab) => lab.name).join(', ')}
                {unassigned.length > 3 && <span className="text-ds-muted"> +{unassigned.length - 3} more</span>}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              setLinkForm({ labId: '', personId: '' });
              setLinkOpen(true);
            }}
            disabled={!canEdit}
            className="ds-glass-pill text-xs font-bold disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Link2 className="h-3.5 w-3.5" aria-hidden />
            Link a clinic
          </button>
      </div>

      <SaveBar show={dirty} message="Unsaved clinic assignments">
        <button type="button" onClick={discardDraft} className="ds-glass-pill text-xs">
          Discard
        </button>
        <button type="button" onClick={saveDraft} disabled={!canEdit} className="ds-glass-pill text-xs font-bold disabled:opacity-50 disabled:cursor-not-allowed">
          Save assignments
        </button>
      </SaveBar>

      {/* ── create / edit partner ─────────────────────────────────────── */}
      <Modal
        open={!!editor?.open}
        onClose={() => setEditor(null)}
        label={editor?.person ? `Edit ${editor.person.name}` : 'New partner'}
        maxWidth="max-w-lg"
      >
        <div className="space-y-3 p-1">
          <Field label="Name" required error={formError ?? undefined}>
            {(control) => (
              <input
                {...control}
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="Partner or referrer name"
              />
            )}
          </Field>
          <Field label="Contact" hint="Phone, email — whatever identifies them on a statement.">
            {(control) => (
              <input
                {...control}
                value={form.contact ?? ''}
                onChange={(event) => setForm({ ...form, contact: event.target.value })}
                placeholder="0300 1234567"
              />
            )}
          </Field>
          <Field
            label="Rate scope"
            hint="One rate for all their clinics, or a rate negotiated per clinic."
          >
            {(control) => (
              <GlassSelect
                triggerId={control.id}
                value={form.rateScope}
                onChange={(value) => setForm({ ...form, rateScope: value as PersonRateScope })}
                ariaLabel="Rate scope"
                className="h-9 w-full px-3 text-xs font-semibold text-ds-ink"
                options={[
                  { value: 'person', label: 'Per partner — one rate everywhere' },
                  { value: 'clinic', label: 'Per clinic — override per clinic' },
                ]}
              />
            )}
          </Field>
          <Field
            label="Default commission rate (%)"
            hint={
              form.rateScope === 'clinic'
                ? 'Used for any clinic without its own override.'
                : 'Applied to the money each of their clinics collects.'
            }
          >
            {(control) => (
              <input
                {...control}
                type="number"
                min={0}
                max={100}
                step={0.5}
                value={form.commissionRate}
                onChange={(event) => setForm({ ...form, commissionRate: Number(event.target.value) })}
              />
            )}
          </Field>

          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setEditor(null)} className="ds-glass-pill text-xs">
              Cancel
            </button>
            <button type="button" onClick={commitPerson} disabled={!canEdit} className="ds-glass-pill text-xs font-bold disabled:opacity-50 disabled:cursor-not-allowed">
              {editor?.person ? 'Save partner' : 'Add partner'}
            </button>
          </div>
        </div>
      </Modal>

      {/* ── assign clinics to one partner ─────────────────────────────── */}
      <Modal
        open={!!assignmentModalPerson}
        onClose={() => setAssignFor(null)}
        label={assignmentModalPerson ? `Clinics for ${assignmentModalPerson.name}` : 'Clinics'}
        maxWidth="max-w-xl"
      >
        {assignmentModalPerson && (
          <div className="space-y-3 p-1">
            <p className="text-[11px] leading-relaxed text-ds-muted">
              Tick the clinics this partner owns. Changes are held until you save, so several clinics can be linked
              in one go.
            </p>
            <label className="relative block">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ds-muted" aria-hidden />
              <input
                type="search"
                value={clinicSearch}
                onChange={(event) => setClinicSearch(event.target.value)}
                placeholder="Search clinics"
                aria-label="Search clinics to assign"
                className="ds-input w-full pl-9 text-xs"
              />
            </label>
            <ul className="max-h-[50vh] divide-y divide-ds-line overflow-auto rounded-xl border border-ds-line">
              {assignmentClinics.length === 0 && (
                <li className="px-3 py-4 text-xs text-ds-muted">
                  Every clinic already belongs to another partner.
                </li>
              )}
              {assignmentClinics.length > 0 && assignmentClinicsFiltered.length === 0 && (
                <li className="px-3 py-4 text-xs text-ds-muted">
                  No clinic matches “{clinicSearch}”.
                </li>
              )}
              {assignmentClinicsFiltered.map((lab) => {
                const owner = ownerOf(lab.id);
                const mine = owner?.id === assignmentModalPerson.id;
                const other = owner && !mine ? owner : null;
                return (
                  <li key={lab.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                    <label className="flex min-w-0 flex-1 items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        checked={mine}
                        disabled={!canEdit}
                        onChange={() => assign(lab.id, mine ? null : assignmentModalPerson.id)}
                        aria-label={`${mine ? 'Unassign' : 'Assign'} ${lab.name}`}
                      />
                      <span className={other ? 'text-ds-muted' : 'font-semibold text-ds-body'}>{lab.name}</span>
                      {other && <span className="text-[10.5px] text-ds-muted">· {other.name}</span>}
                    </label>
                    {mine && assignmentModalPerson.rateScope === 'clinic' && (
                      <label className="flex items-center gap-1 text-[10.5px] text-ds-muted">
                        rate %
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step={0.5}
                          disabled={!canEdit}
                          placeholder={String(assignmentModalPerson.commissionRate)}
                          value={draft[lab.id]?.rateOverride ?? ''}
                          onChange={(event) => setOverride(lab.id, event.target.value)}
                          aria-label={`Commission rate for ${lab.name}`}
                          className="ds-input h-7 w-20 text-xs"
                        />
                      </label>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-ds-muted">
                {clinicsOf(assignmentModalPerson.id).length} assigned
                {otherOwnedCount > 0 && (
                  <>
                    {' · '}
                    <button
                      type="button"
                      onClick={() => setShowOtherClinics((value) => !value)}
                      className="cursor-pointer font-semibold text-ds-body hover:underline underline-offset-2"
                    >
                      {showOtherClinics ? 'hide' : 'show'} {otherOwnedCount} owned by others
                    </button>
                  </>
                )}
              </span>
              <div className="flex gap-2">
                <button type="button" onClick={discardDraft} className="ds-glass-pill text-xs">
                  Discard
                </button>
                <button
                  type="button"
                  onClick={() => {
                    saveDraft();
                    setAssignFor(null);
                  }}
                  className="ds-glass-pill text-xs font-bold"
                >
                  Save assignments
                </button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* ── link one clinic to a partner ───────────────────────────────── */}
      <Modal open={linkOpen} onClose={() => setLinkOpen(false)} label="Link a clinic to an owner" maxWidth="max-w-md">
        <div className="space-y-3 p-1">
          <p className="text-[11px] leading-relaxed text-ds-muted">
            A clinic with no partner belongs to {OWNER_PERSON_NAME} — the practice itself. Choose a partner to give it
            away, or choose the owner to take a clinic back from a partner. Nothing is reassigned until you press Link.
          </p>
          <Field label="Clinic" required>
            {(control) => (
              <GlassSelect
                triggerId={control.id}
                value={linkForm.labId}
                onChange={(labId) => setLinkForm({ ...linkForm, labId })}
                ariaLabel="Clinic"
                searchable
                className="h-9 w-full px-3 text-xs font-semibold text-ds-ink"
                options={[
                  { value: '', label: 'Choose clinic…' },
                  ...linkableClinics.map((lab) => {
                    const current = ownerOf(lab.id);
                    return {
                      value: lab.id,
                      label: `${lab.name}${current ? ` — currently ${current.name}` : ''}`,
                      group: current ? 'With a partner' : `With ${OWNER_PERSON_NAME}`,
                    };
                  }),
                ]}
              />
            )}
          </Field>
          <Field label="Partner or owner" hint="A partner earns commission; the owner is the practice and earns none." required>
            {(control) => (
              <GlassSelect
                triggerId={control.id}
                value={linkForm.personId}
                onChange={(personId) => setLinkForm({ ...linkForm, personId })}
                ariaLabel="Partner or owner"
                className="h-9 w-full px-3 text-xs font-semibold text-ds-ink"
                options={[
                  { value: '', label: 'Choose partner or owner…' },
                  { value: OWNER_PERSON_ID, label: `${OWNER_PERSON_NAME} — no commission`, group: 'Ownership' },
                  ...persons.map((person) => ({
                    value: person.id,
                    label: person.name,
                    group: 'Partners',
                  })),
                ]}
              />
            )}
          </Field>
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setLinkOpen(false)} className="ds-glass-pill text-xs">
              Cancel
            </button>
            <button
              type="button"
              onClick={linkClinic}
              disabled={!linkValid || !canEdit}
              className="ds-glass-pill text-xs font-bold disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Link clinic
            </button>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={!!deleteTarget}
        title={`Delete ${deleteTarget?.name ?? 'partner'}?`}
        tone="rose"
        typedPhrase="DELETE"
        confirmLabel="Delete partner"
        consequences={[
          `${deleteTarget ? clinicsOf(deleteTarget.id).length : 0} clinic(s) become unassigned and stop earning commission.`,
          'Partners with recorded payouts cannot be deleted until those payouts are reopened.',
          'Invoices, payments and case history are untouched.',
        ]}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deletePerson(deleteTarget)}
      >
        {deleteTarget && hasPayouts(deleteTarget.id) && (
          <p className="text-xs font-semibold text-ds-risk">
            This partner has commission payouts recorded. Deleting them removes that record of money already paid.
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
};

const blankPerson = (): Person => ({
  id: newPersonId(),
  name: '',
  contact: '',
  commissionRate: 0,
  rateScope: 'person',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

const hasPayouts = (personId: string): boolean => {
  try {
    return commissionPayoutsRepo.all().some((row) => row.personId === personId);
  } catch {
    return false;
  }
};
