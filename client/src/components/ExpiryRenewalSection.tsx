import { CalendarPlus, RotateCcw } from 'lucide-react';
import type { EvaluatedMember, LicenseClass, MemberLicense, TrafficLight } from '@shared/types';
import {
  addMonthsIso,
  formatDateDe,
  getTodayIsoDate,
  isValidIsoDate,
  LICENSE_CLASS_SHORT_LABELS,
} from '@shared/licenseRules';

export const LICENSE_RENEWAL_MONTHS = 60;
export const CARD_RENEWAL_MONTHS = 180;

export function buildInitialExpiryDrafts(member: EvaluatedMember): {
  licenseExpiryDrafts: Partial<Record<LicenseClass, string>>;
  cardExpiryDraft: string;
} {
  const licenseExpiryDrafts: Partial<Record<LicenseClass, string>> = {};
  for (const lic of member.licenses) {
    if (lic.expires_at) {
      licenseExpiryDrafts[lic.license_class] = lic.expires_at;
    }
  }
  return {
    licenseExpiryDrafts,
    cardExpiryDraft: member.card_expires_at ?? '',
  };
}

export function computeExtendedExpiry(current: string | null | undefined, months: number): string {
  const today = getTodayIsoDate();
  const base = isValidIsoDate(current) && current > today ? current : today;
  return addMonthsIso(base, months);
}

function expiryBadgeClass(status: TrafficLight): string {
  if (status === 'red') {
    return 'bg-red-100 text-red-700 dark:bg-red-950/70 dark:text-red-300';
  }
  if (status === 'yellow') {
    return 'bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300';
  }
  return 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300';
}

interface ExpiryRenewalRowProps {
  label: string;
  subLabel?: string;
  originalExpiresAt: string | null;
  draftValue: string;
  minDate?: string;
  status: TrafficLight;
  ariaLabel: string;
  extendButtonLabel: string;
  extendButtonTitle: string;
  onChange: (value: string) => void;
  onExtend: () => void;
}

function ExpiryRenewalRow({
  label,
  subLabel,
  originalExpiresAt,
  draftValue,
  minDate,
  status,
  ariaLabel,
  extendButtonLabel,
  extendButtonTitle,
  onChange,
  onExtend,
}: ExpiryRenewalRowProps) {
  const isChanged = Boolean(draftValue && draftValue !== originalExpiresAt);

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${
        isChanged
          ? 'border-emerald-300 bg-emerald-50/70 dark:border-emerald-800 dark:bg-emerald-950/30'
          : 'border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900'
      }`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-semibold text-slate-900 dark:text-white">{label}</span>
        {subLabel && (
          <span className="text-[11px] text-slate-500 dark:text-slate-400">{subLabel}</span>
        )}
        <span
          className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
            isChanged
              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/70 dark:text-emerald-200'
              : expiryBadgeClass(status)
          }`}
        >
          {isChanged ? `neu: ${formatDateDe(draftValue)}` : `bis ${formatDateDe(originalExpiresAt)}`}
        </span>
      </div>

      <div className="flex items-center gap-1.5">
        <input
          type="date"
          aria-label={ariaLabel}
          className="input-field !min-h-[32px] !w-auto !px-2 !py-1 text-xs"
          value={draftValue}
          min={minDate}
          onChange={(e) => onChange(e.target.value)}
          required
        />
        <button
          type="button"
          onClick={onExtend}
          title={extendButtonTitle}
          className="btn-secondary !min-h-[32px] shrink-0 !px-2 !py-1 text-xs"
        >
          <CalendarPlus className="h-3.5 w-3.5" />
          <span>{extendButtonLabel}</span>
        </button>
      </div>
    </div>
  );
}

interface ExpiryRenewalSectionProps {
  member: EvaluatedMember;
  expiringLicenses: MemberLicense[];
  hasExpiringCard: boolean;
  licenseExpiryDrafts: Partial<Record<LicenseClass, string>>;
  cardExpiryDraft: string;
  pendingRenewalCount: number;
  onLicenseDraftChange: (cls: LicenseClass, value: string) => void;
  onCardDraftChange: (value: string) => void;
  onExtendLicense: (cls: LicenseClass) => void;
  onExtendAllLicenses: () => void;
  onExtendCard: () => void;
  onReset: () => void;
}

export function ExpiryRenewalSection({
  member,
  expiringLicenses,
  hasExpiringCard,
  licenseExpiryDrafts,
  cardExpiryDraft,
  pendingRenewalCount,
  onLicenseDraftChange,
  onCardDraftChange,
  onExtendLicense,
  onExtendAllLicenses,
  onExtendCard,
  onReset,
}: ExpiryRenewalSectionProps) {
  if (expiringLicenses.length === 0 && !hasExpiringCard) {
    return null;
  }

  const evalLicenseByClass = new Map(
    member.evaluation.licenses.map((el) => [el.license_class, el]),
  );

  return (
    <div className="mt-3 space-y-2 border-t border-slate-200 pt-2.5 dark:border-slate-700/80">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          Befristete Führerscheine verlängern
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          {expiringLicenses.length >= 2 && (
            <button
              type="button"
              onClick={onExtendAllLicenses}
              title="Alle befristeten Klassen um 5 Jahre verlängern (bei bereits abgelaufenen ab heute)"
              className="inline-flex min-h-[28px] items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <CalendarPlus className="h-3 w-3 text-fire-600" />
              <span>Alle +5 J.</span>
            </button>
          )}
          {pendingRenewalCount > 0 && (
            <button
              type="button"
              onClick={onReset}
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
        {expiringLicenses.map((lic) => {
          const shortLabel = LICENSE_CLASS_SHORT_LABELS[lic.license_class];
          const evalLic = evalLicenseByClass.get(lic.license_class);
          return (
            <ExpiryRenewalRow
              key={lic.license_class}
              label={shortLabel}
              subLabel={lic.key_numbers.length > 0 ? `SZ ${lic.key_numbers.join(',')}` : undefined}
              originalExpiresAt={lic.expires_at}
              draftValue={licenseExpiryDrafts[lic.license_class] ?? lic.expires_at ?? ''}
              minDate={lic.issued_at ?? undefined}
              status={evalLic?.status ?? 'green'}
              ariaLabel={`Ablaufdatum Klasse ${shortLabel}`}
              extendButtonLabel="+5 J."
              extendButtonTitle={`Klasse ${shortLabel} um 5 Jahre verlängern (bei Ablauf ab heute)`}
              onChange={(val) => onLicenseDraftChange(lic.license_class, val)}
              onExtend={() => onExtendLicense(lic.license_class)}
            />
          );
        })}

        {hasExpiringCard && (
          <ExpiryRenewalRow
            label="EU-Karte (4b)"
            originalExpiresAt={member.card_expires_at}
            draftValue={cardExpiryDraft}
            minDate={member.card_issued_at ?? undefined}
            status={member.evaluation.cardStatus}
            ariaLabel="Ablaufdatum EU-Karte (4b)"
            extendButtonLabel="+15 J."
            extendButtonTitle="EU-Karte (4b) um 15 Jahre verlängern (bei Ablauf ab heute)"
            onChange={onCardDraftChange}
            onExtend={onExtendCard}
          />
        )}
      </div>

      {pendingRenewalCount > 0 && (
        <p className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
          {pendingRenewalCount === 1
            ? '1 Ablaufdatum wird'
            : `${pendingRenewalCount} Ablaufdaten werden`}{' '}
          beim Speichern aktualisiert und automatisch im Prüfprotokoll &amp; Audit-Log vermerkt.
        </p>
      )}
    </div>
  );
}
