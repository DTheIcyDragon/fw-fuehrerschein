import React, { useEffect, useState } from 'react';
import {
  CalendarPlus,
  CheckCircle2,
  ClipboardCheck,
  RotateCcw,
  Search,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import type {
  EvaluatedMember,
  InspectionLicenseRenewal,
  InspectionResult,
  LicenseClass,
  TrafficLight,
} from '@shared/types';
import {
  addMonthsIso,
  formatDateDe,
  getTodayIsoDate,
  isValidIsoDate,
  LICENSE_CLASS_SHORT_LABELS,
} from '@shared/licenseRules';
import { api, ApiError } from '../api';
import { useToast } from '../contexts/ToastContext';
import { ModalShell } from './ModalShell';

function expiryBadgeClass(status: TrafficLight): string {
  if (status === 'red') {
    return 'bg-red-100 text-red-700 dark:bg-red-950/70 dark:text-red-300';
  }
  if (status === 'yellow') {
    return 'bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300';
  }
  return 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300';
}

interface InspectionModalProps {
  open: boolean;
  members: EvaluatedMember[];
  initialMemberId?: number | null;
  loadAllActive?: boolean;
  onClose: () => void;
  onSaved: () => void;
}

export function InspectionModal({
  open,
  members,
  initialMemberId,
  loadAllActive = false,
  onClose,
  onSaved,
}: InspectionModalProps) {
  const { showToast } = useToast();
  const [fetchedMembers, setFetchedMembers] = useState<EvaluatedMember[] | null>(null);
  const [memberSearch, setMemberSearch] = useState('');
  const [memberId, setMemberId] = useState<number>(0);
  const [inspectedAt, setInspectedAt] = useState(getTodayIsoDate());
  const [result, setResult] = useState<InspectionResult>('ok');
  const [notes, setNotes] = useState('');
  const [checkedEuCard, setCheckedEuCard] = useState(true);
  const [checkedFwLicense, setCheckedFwLicense] = useState(false);
  const [checkedRestrictions, setCheckedRestrictions] = useState(false);
  const [licenseExpiryDrafts, setLicenseExpiryDrafts] = useState<
    Partial<Record<LicenseClass, string>>
  >({});
  const [cardExpiryDraft, setCardExpiryDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sourceMembers = fetchedMembers ?? members;
  const selectableMembers = sourceMembers.filter(
    (m) => m.status === 'active' || m.id === initialMemberId,
  );
  const selectedMember = selectableMembers.find((m) => m.id === memberId) ?? null;

  useEffect(() => {
    if (!open) return;
    setError(null);
    setMemberSearch('');
    setInspectedAt(getTodayIsoDate());
    setResult('ok');
    setNotes('');
    setCheckedEuCard(true);

    let active = true;
    if (loadAllActive && !initialMemberId) {
      api
        .listMembers({ status: 'active' })
        .then((list) => {
          if (!active) return;
          setFetchedMembers(list);
          setMemberId((prev) => (prev === 0 && list.length > 0 ? list[0].id : prev));
        })
        .catch(() => {
          // fallback to provided members list
        });
    } else {
      setFetchedMembers(null);
    }

    const candidates = members.filter((m) => m.status === 'active' || m.id === initialMemberId);
    if (initialMemberId) {
      setMemberId(initialMemberId);
    } else if (candidates.length > 0) {
      setMemberId(candidates[0].id);
    } else {
      setMemberId(0);
    }

    return () => {
      active = false;
    };
  }, [open, initialMemberId, loadAllActive, members]);

  useEffect(() => {
    if (!open || !selectedMember) return;
    const hasFw = selectedMember.licenses.some(
      (l) => l.license_class === 'FW_475' || l.license_class === 'FW_750',
    );
    const hasRestrictions =
      selectedMember.global_key_numbers.length > 0 ||
      selectedMember.licenses.some((l) => l.key_numbers.length > 0);
    setCheckedFwLicense(hasFw);
    setCheckedRestrictions(hasRestrictions);

    const nextDrafts: Partial<Record<LicenseClass, string>> = {};
    for (const lic of selectedMember.licenses) {
      if (lic.expires_at) {
        nextDrafts[lic.license_class] = lic.expires_at;
      }
    }
    setLicenseExpiryDrafts(nextDrafts);
    setCardExpiryDraft(selectedMember.card_expires_at ?? '');
  }, [open, selectedMember]);

  const expiringLicenses = selectedMember
    ? selectedMember.licenses.filter((l) => Boolean(l.expires_at))
    : [];
  const unexpiringLicenses = selectedMember
    ? selectedMember.licenses.filter((l) => !l.expires_at)
    : [];
  const hasExpiringCard = Boolean(selectedMember?.card_expires_at);

  const pendingLicenseRenewals: InspectionLicenseRenewal[] = expiringLicenses
    .filter((l) => {
      const draft = licenseExpiryDrafts[l.license_class];
      return Boolean(draft && draft !== l.expires_at);
    })
    .map((l) => ({
      license_class: l.license_class,
      expires_at: licenseExpiryDrafts[l.license_class]!,
    }));

  const pendingCardRenewal =
    hasExpiringCard && cardExpiryDraft && cardExpiryDraft !== selectedMember?.card_expires_at
      ? cardExpiryDraft
      : null;

  const pendingRenewalCount = pendingLicenseRenewals.length + (pendingCardRenewal ? 1 : 0);

  const extendLicenseClass = (cls: LicenseClass, months: number) => {
    setLicenseExpiryDrafts((prev) => {
      const current = prev[cls];
      const base = isValidIsoDate(current) ? current : getTodayIsoDate();
      return { ...prev, [cls]: addMonthsIso(base, months) };
    });
  };

  const extendAllExpiringClasses = () => {
    setLicenseExpiryDrafts((prev) => {
      const next = { ...prev };
      for (const lic of expiringLicenses) {
        const current = next[lic.license_class] ?? lic.expires_at;
        const base = isValidIsoDate(current) ? current : getTodayIsoDate();
        next[lic.license_class] = addMonthsIso(base, 60);
      }
      return next;
    });
  };

  const extendCardExpiry = (months: number) => {
    const base = isValidIsoDate(cardExpiryDraft) ? cardExpiryDraft : getTodayIsoDate();
    setCardExpiryDraft(addMonthsIso(base, months));
  };

  const resetRenewals = () => {
    if (!selectedMember) return;
    const nextDrafts: Partial<Record<LicenseClass, string>> = {};
    for (const lic of selectedMember.licenses) {
      if (lic.expires_at) {
        nextDrafts[lic.license_class] = lic.expires_at;
      }
    }
    setLicenseExpiryDrafts(nextDrafts);
    setCardExpiryDraft(selectedMember.card_expires_at ?? '');
  };

  const q = memberSearch.trim().toLowerCase();
  const filteredMembers = q
    ? selectableMembers.filter((m) =>
        `${m.last_name} ${m.first_name} ${m.unit ?? ''} ${m.personnel_number ?? ''}`
          .toLowerCase()
          .includes(q),
      )
    : selectableMembers;

  const hasFwClass = Boolean(
    selectedMember?.licenses.some(
      (l) => l.license_class === 'FW_475' || l.license_class === 'FW_750',
    ),
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memberId) {
      setError('Bitte einen Kameraden auswählen.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.createInspection({
        member_id: memberId,
        inspected_at: inspectedAt,
        result,
        notes: notes.trim() || null,
        checked_eu_card: checkedEuCard,
        checked_fw_license: checkedFwLicense,
        checked_restrictions: checkedRestrictions,
        ...(pendingLicenseRenewals.length > 0 ? { license_renewals: pendingLicenseRenewals } : {}),
        ...(pendingCardRenewal ? { card_expires_at: pendingCardRenewal } : {}),
      });
      showToast(
        pendingRenewalCount > 0
          ? 'Führerscheinkontrolle & Verlängerung gespeichert.'
          : 'Führerscheinkontrolle gespeichert.',
        'success',
      );
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Kontrolle konnte nicht gespeichert werden.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      title="Führerscheinkontrolle erfassen"
      icon={<ClipboardCheck className="h-5 w-5 text-fire-600" />}
      maxWidthClass="max-w-xl"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose} disabled={saving}>
            Abbrechen
          </button>
          <button
            type="submit"
            form="inspection-modal-form"
            className="btn-primary"
            disabled={saving}
          >
            {saving
              ? 'Speichert…'
              : pendingRenewalCount > 0
                ? 'Kontrolle & Verlängerung speichern'
                : 'Kontrolle speichern'}
          </button>
        </>
      }
    >
      <form id="inspection-modal-form" onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/60 dark:text-red-300">
            {error}
          </div>
        )}

        {/* Durchsuchbare Kameraden-Auswahl */}
        {!initialMemberId && (
          <div className="space-y-2">
            <label className="block text-sm font-medium">Kamerad / Fahrer auswählen</label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                className="input-field pl-9"
                placeholder="Name, Einheit oder Personalnummer suchen…"
                value={memberSearch}
                onChange={(e) => setMemberSearch(e.target.value)}
              />
            </div>
            <div className="max-h-40 overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100 dark:border-slate-800 dark:divide-slate-800">
              {filteredMembers.length === 0 ? (
                <div className="p-3 text-center text-xs text-slate-500">
                  Kein passender Kamerad gefunden.
                </div>
              ) : (
                filteredMembers.map((m) => {
                  const selected = m.id === memberId;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setMemberId(m.id)}
                      className={`flex min-h-[42px] w-full items-center justify-between px-3 py-2 text-left text-sm transition-colors ${
                        selected
                          ? 'bg-fire-50 font-semibold text-fire-900 dark:bg-fire-950/80 dark:text-fire-200'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <span>
                        {m.last_name}, {m.first_name}
                      </span>
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        {m.unit || m.personnel_number || ''}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Prüfkarte zum Abgleich mit dem Originaldokument */}
        {selectedMember && (
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs dark:border-slate-800 dark:bg-slate-800/50">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-semibold text-slate-900 dark:text-white">
                Prüfkarte: {selectedMember.first_name} {selectedMember.last_name}
              </p>
              {selectedMember.unit && (
                <span className="rounded bg-white px-2 py-0.5 text-slate-600 dark:bg-slate-900 dark:text-slate-300">
                  {selectedMember.unit}
                </span>
              )}
            </div>

            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <div>
                <span className="text-slate-500 dark:text-slate-400">FS-Nummer: </span>
                <strong className="font-mono">{selectedMember.license_number || '–'}</strong>
              </div>
              {!hasExpiringCard && (
                <div>
                  <span className="text-slate-500 dark:text-slate-400">Karten-Ablauf (4b): </span>
                  <strong>–</strong>
                </div>
              )}
            </div>

            {/* Befristete Klassen & EU-Karte (4b) direkt verlängerbar */}
            {(expiringLicenses.length > 0 || hasExpiringCard) && (
              <div className="mt-3 space-y-2 border-t border-slate-200 pt-2.5 dark:border-slate-700/80">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    Befristete Führerscheine verlängern
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {expiringLicenses.length >= 2 && (
                      <button
                        type="button"
                        onClick={extendAllExpiringClasses}
                        title="Alle befristeten Klassen um 5 Jahre verlängern"
                        className="inline-flex min-h-[28px] items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        <CalendarPlus className="h-3 w-3 text-fire-600" />
                        <span>Alle +5 J.</span>
                      </button>
                    )}
                    {pendingRenewalCount > 0 && (
                      <button
                        type="button"
                        onClick={resetRenewals}
                        title="Geänderte Ablaufdaten zurücksetzen"
                        className="inline-flex min-h-[28px] items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>Zurücksetzen</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="space-y-1.5">
                  {expiringLicenses.map((l) => {
                    const draft = licenseExpiryDrafts[l.license_class] ?? l.expires_at ?? '';
                    const isChanged = Boolean(draft && draft !== l.expires_at);
                    const evalLic = selectedMember.evaluation.licenses.find(
                      (el) => el.license_class === l.license_class,
                    );
                    return (
                      <div
                        key={l.license_class}
                        className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${
                          isChanged
                            ? 'border-emerald-300 bg-emerald-50/70 dark:border-emerald-800 dark:bg-emerald-950/30'
                            : 'border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900'
                        }`}
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-slate-900 dark:text-white">
                            {LICENSE_CLASS_SHORT_LABELS[l.license_class]}
                          </span>
                          {l.key_numbers.length > 0 && (
                            <span className="text-[11px] text-slate-500 dark:text-slate-400">
                              SZ {l.key_numbers.join(',')}
                            </span>
                          )}
                          <span
                            className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                              isChanged
                                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/70 dark:text-emerald-200'
                                : expiryBadgeClass(evalLic?.status ?? 'green')
                            }`}
                          >
                            {isChanged
                              ? `neu: ${formatDateDe(draft)}`
                              : `bis ${formatDateDe(l.expires_at)}`}
                          </span>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <input
                            type="date"
                            aria-label={`Ablaufdatum Klasse ${LICENSE_CLASS_SHORT_LABELS[l.license_class]}`}
                            className="input-field !min-h-[32px] !w-auto !px-2 !py-1 text-xs"
                            value={draft}
                            onChange={(e) =>
                              setLicenseExpiryDrafts((prev) => ({
                                ...prev,
                                [l.license_class]: e.target.value,
                              }))
                            }
                            required
                          />
                          <button
                            type="button"
                            onClick={() => extendLicenseClass(l.license_class, 60)}
                            title={`Klasse ${LICENSE_CLASS_SHORT_LABELS[l.license_class]} um 5 Jahre verlängern`}
                            className="btn-secondary !min-h-[32px] shrink-0 !px-2 !py-1 text-xs"
                          >
                            <CalendarPlus className="h-3.5 w-3.5" />
                            <span>+5 J.</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}

                  {hasExpiringCard && (
                    <div
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${
                        pendingCardRenewal
                          ? 'border-emerald-300 bg-emerald-50/70 dark:border-emerald-800 dark:bg-emerald-950/30'
                          : 'border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900'
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-slate-900 dark:text-white">
                          EU-Karte (4b)
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                            pendingCardRenewal
                              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/70 dark:text-emerald-200'
                              : expiryBadgeClass(selectedMember.evaluation.cardStatus)
                          }`}
                        >
                          {pendingCardRenewal
                            ? `neu: ${formatDateDe(pendingCardRenewal)}`
                            : `bis ${formatDateDe(selectedMember.card_expires_at)}`}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <input
                          type="date"
                          aria-label="Ablaufdatum EU-Karte (4b)"
                          className="input-field !min-h-[32px] !w-auto !px-2 !py-1 text-xs"
                          value={cardExpiryDraft}
                          onChange={(e) => setCardExpiryDraft(e.target.value)}
                          required
                        />
                        <button
                          type="button"
                          onClick={() => extendCardExpiry(180)}
                          title="EU-Karte (4b) um 15 Jahre verlängern"
                          className="btn-secondary !min-h-[32px] shrink-0 !px-2 !py-1 text-xs"
                        >
                          <CalendarPlus className="h-3.5 w-3.5" />
                          <span>+15 J.</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {pendingRenewalCount > 0 && (
                  <p className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                    {pendingRenewalCount === 1
                      ? '1 Ablaufdatum wird'
                      : `${pendingRenewalCount} Ablaufdaten werden`}{' '}
                    beim Speichern aktualisiert und automatisch im Prüfprotokoll &amp; Audit-Log
                    vermerkt.
                  </p>
                )}
              </div>
            )}

            {/* Unbefristete Klassen */}
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {selectedMember.licenses.length === 0 ? (
                <span className="text-slate-400">Keine Klassen eingetragen</span>
              ) : (
                unexpiringLicenses.map((l) => (
                  <span
                    key={l.license_class}
                    className="rounded border border-slate-200 bg-white px-2 py-0.5 font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                  >
                    {LICENSE_CLASS_SHORT_LABELS[l.license_class]} (unbefristet)
                    {l.key_numbers.length > 0 ? ` · SZ ${l.key_numbers.join(',')}` : ''}
                  </span>
                ))
              )}
            </div>

            {selectedMember.global_key_numbers.length > 0 && (
              <p className="mt-2 flex items-center gap-1 text-amber-800 dark:text-amber-300">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                <span>Globale Schlüsselzahlen: {selectedMember.global_key_numbers.join(', ')}</span>
              </p>
            )}
          </div>
        )}

        {/* Geprüfte Dokumente / Checkboxes */}
        <div className="space-y-2 rounded-xl border border-slate-200 p-3.5 dark:border-slate-800">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            Dokumenten-Abgleich (Sichtprüfung)
          </p>
          <label className="flex min-h-[38px] cursor-pointer items-center gap-2.5 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300 text-fire-600 focus:ring-fire-500"
              checked={checkedEuCard}
              onChange={(e) => setCheckedEuCard(e.target.checked)}
            />
            <span>Original-EU-Führerschein (Plastikkarte / Papier) vorgelegt</span>
          </label>

          <label className="flex min-h-[38px] cursor-pointer items-center gap-2.5 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300 text-fire-600 focus:ring-fire-500"
              checked={checkedFwLicense}
              onChange={(e) => setCheckedFwLicense(e.target.checked)}
            />
            <span>
              FW-Fahrberechtigung vorgelegt{' '}
              {hasFwClass ? '(bei FW-Klassen erforderlich)' : '(falls vorhanden)'}
            </span>
          </label>

          <label className="flex min-h-[38px] cursor-pointer items-center gap-2.5 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300 text-fire-600 focus:ring-fire-500"
              checked={checkedRestrictions}
              onChange={(e) => setCheckedRestrictions(e.target.checked)}
            />
            <span>Auflagen / Schlüsselzahlen & Fristen mit Dokument abgeglichen</span>
          </label>
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium">Kontrolldatum</label>
          <input
            type="date"
            className="input-field"
            value={inspectedAt}
            max={getTodayIsoDate()}
            onChange={(e) => setInspectedAt(e.target.value)}
            required
          />
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium">Ergebnis der Sichtprüfung</label>
          <div className="grid gap-2 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => setResult('ok')}
              className={`flex min-h-[48px] items-center gap-2.5 rounded-xl border p-3 text-left text-sm font-medium transition-colors ${
                result === 'ok'
                  ? 'border-emerald-500 bg-emerald-50 text-emerald-900 ring-2 ring-emerald-500/20 dark:border-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-200'
                  : 'border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
              }`}
            >
              <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span>Ohne Beanstandung</span>
            </button>

            <button
              type="button"
              onClick={() => setResult('issue')}
              className={`flex min-h-[48px] items-center gap-2.5 rounded-xl border p-3 text-left text-sm font-medium transition-colors ${
                result === 'issue'
                  ? 'border-red-500 bg-red-50 text-red-900 ring-2 ring-red-500/20 dark:border-red-600 dark:bg-red-950/60 dark:text-red-200'
                  : 'border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
              }`}
            >
              <XCircle className="h-5 w-5 shrink-0 text-red-600 dark:text-red-400" />
              <span>Beanstandung / Mangel</span>
            </button>
          </div>
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium">
            Bemerkung {result === 'issue' ? '(bei Beanstandung empfohlen)' : '(optional)'}
          </label>
          <textarea
            rows={2}
            className="input-field min-h-[68px]"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={
              result === 'issue'
                ? 'z. B. Dokument nicht vorgelegt, unleserlich, geänderte Auflagen…'
                : 'z. B. Originaldokument beim Dienstabend vorgelegt'
            }
          />
        </div>
      </form>
    </ModalShell>
  );
}
