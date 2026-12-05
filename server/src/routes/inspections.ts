import { Router } from 'express';
import {
  formatDateDe,
  getTodayIsoDate,
  isLicenseClass,
  isValidIsoDate,
  LICENSE_CLASS_SHORT_LABELS,
} from '../../../shared/licenseRules.js';
import type {
  AuditLogEntry,
  Inspection,
  InspectionResult,
  LicenseClass,
} from '../../../shared/types.js';
import { type AppDatabase, writeAuditLog } from '../db/database.js';
import { type AuthRequest, requireAuth, requireRole } from '../middleware/auth.js';
import type { EvaluationService } from '../services/evaluation.js';
import { asyncHandler, HttpError } from '../utils/asyncHandler.js';

interface MemberRenewalRow {
  id: number;
  first_name: string;
  last_name: string;
  unit: string | null;
  card_issued_at: string | null;
  card_expires_at: string | null;
}

interface MemberLicenseRow {
  license_class: LicenseClass;
  issued_at: string | null;
  expires_at: string | null;
}

interface ParsedLicenseRenewal {
  license_class: LicenseClass;
  expires_at: string;
}

interface AppliedExpiryChange {
  kind: 'license' | 'card';
  target: string;
  label: string;
  license_class?: LicenseClass;
  old_expires_at: string;
  new_expires_at: string;
  direction: 'extended' | 'adjusted';
}

function parseLicenseRenewalsInput(raw: unknown): ParsedLicenseRenewal[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'license_renewals muss ein Array sein');
  }

  const seen = new Set<LicenseClass>();
  const parsed: ParsedLicenseRenewal[] = [];

  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      throw new HttpError(400, 'Ungültiger Verlängerungs-Eintrag');
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.license_class !== 'string') {
      throw new HttpError(400, 'license_class muss ein String sein');
    }
    const lc = obj.license_class.trim();
    if (!isLicenseClass(lc)) {
      throw new HttpError(400, `Unbekannte Führerscheinklasse: ${lc}`);
    }
    if (seen.has(lc)) {
      throw new HttpError(400, `Doppelter Eintrag für Führerscheinklasse ${lc} in license_renewals`);
    }
    if (typeof obj.expires_at !== 'string') {
      throw new HttpError(400, `Ablaufdatum (${lc}) hat kein gültiges Datum (YYYY-MM-DD)`);
    }
    const newExpiresAt = obj.expires_at.trim();
    if (!isValidIsoDate(newExpiresAt)) {
      throw new HttpError(400, `Ablaufdatum (${lc}) hat kein gültiges Datum (YYYY-MM-DD)`);
    }
    seen.add(lc);
    parsed.push({ license_class: lc, expires_at: newExpiresAt });
  }

  return parsed;
}

function parseCardExpiryInput(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'Karten-Ablaufdatum hat kein gültiges Datum (YYYY-MM-DD)');
  }
  const trimmed = raw.trim();
  if (!trimmed || !isValidIsoDate(trimmed)) {
    throw new HttpError(400, 'Karten-Ablaufdatum hat kein gültiges Datum (YYYY-MM-DD)');
  }
  return trimmed;
}

function resolveExpiryChanges(
  member: MemberRenewalRow,
  existingLicenses: MemberLicenseRow[],
  parsedRenewals: ParsedLicenseRenewal[],
  parsedCardExpiry: string | null,
): AppliedExpiryChange[] {
  const changes: AppliedExpiryChange[] = [];
  const licByClass = new Map(existingLicenses.map((l) => [l.license_class, l]));

  for (const item of parsedRenewals) {
    const existingLic = licByClass.get(item.license_class);
    if (!existingLic) {
      throw new HttpError(
        400,
        `Kamerad besitzt die Führerscheinklasse ${item.license_class} nicht`,
      );
    }
    if (!existingLic.expires_at) {
      throw new HttpError(
        400,
        `Klasse ${item.license_class} ist unbefristet und kann hier nicht verlängert werden`,
      );
    }
    if (existingLic.issued_at && item.expires_at < existingLic.issued_at) {
      throw new HttpError(
        400,
        `Ablaufdatum darf nicht vor dem Erteilungsdatum liegen (Klasse ${item.license_class})`,
      );
    }
    if (item.expires_at !== existingLic.expires_at) {
      changes.push({
        kind: 'license',
        target: item.license_class,
        label: LICENSE_CLASS_SHORT_LABELS[item.license_class],
        license_class: item.license_class,
        old_expires_at: existingLic.expires_at,
        new_expires_at: item.expires_at,
        direction: item.expires_at > existingLic.expires_at ? 'extended' : 'adjusted',
      });
    }
  }

  if (parsedCardExpiry !== null) {
    if (!member.card_expires_at) {
      throw new HttpError(400, 'Für diesen Kameraden ist kein Karten-Ablaufdatum hinterlegt');
    }
    if (member.card_issued_at && parsedCardExpiry < member.card_issued_at) {
      throw new HttpError(
        400,
        'Karten-Ablaufdatum darf nicht vor dem Ausstellungsdatum liegen',
      );
    }
    if (parsedCardExpiry !== member.card_expires_at) {
      changes.push({
        kind: 'card',
        target: 'EU_CARD',
        label: 'EU-Karte 4b',
        old_expires_at: member.card_expires_at,
        new_expires_at: parsedCardExpiry,
        direction: parsedCardExpiry > member.card_expires_at ? 'extended' : 'adjusted',
      });
    }
  }

  return changes;
}

function formatExpiryChangesSummary(changes: AppliedExpiryChange[]): string | null {
  if (changes.length === 0) return null;
  const formatEntry = (c: AppliedExpiryChange) =>
    `${c.label} (${formatDateDe(c.old_expires_at)} → ${formatDateDe(c.new_expires_at)})`;

  const extended = changes.filter((c) => c.direction === 'extended').map(formatEntry);
  const adjusted = changes.filter((c) => c.direction === 'adjusted').map(formatEntry);

  const lines: string[] = [];
  if (extended.length > 0) {
    lines.push(`Verlängert: ${extended.join(', ')}`);
  }
  if (adjusted.length > 0) {
    lines.push(`Ablaufdatum angepasst: ${adjusted.join(', ')}`);
  }
  return lines.join('\n');
}

interface InspectionRowWithMember {
  id: number;
  member_id: number;
  inspected_at: string;
  inspector_user_id: number | null;
  inspector_name: string;
  result: InspectionResult;
  notes: string | null;
  cancelled_at: string | null;
  cancelled_by_name: string | null;
  cancel_reason: string | null;
  checked_eu_card: number;
  checked_fw_license: number;
  checked_restrictions: number;
  created_at: string;
  member_first_name: string;
  member_last_name: string;
  member_unit: string | null;
}

function toInspectionDto(row: InspectionRowWithMember): Inspection {
  return {
    id: Number(row.id),
    member_id: Number(row.member_id),
    inspected_at: row.inspected_at,
    inspector_user_id: row.inspector_user_id !== null ? Number(row.inspector_user_id) : null,
    inspector_name: row.inspector_name,
    result: row.result,
    notes: row.notes,
    cancelled_at: row.cancelled_at,
    cancelled_by_name: row.cancelled_by_name,
    cancel_reason: row.cancel_reason,
    checked_eu_card: Boolean(row.checked_eu_card),
    checked_fw_license: Boolean(row.checked_fw_license),
    checked_restrictions: Boolean(row.checked_restrictions),
    created_at: row.created_at,
    member_first_name: row.member_first_name,
    member_last_name: row.member_last_name,
    member_unit: row.member_unit,
  };
}

export function createInspectionsRouter(
  db: AppDatabase,
  evaluation: EvaluationService,
): Router {
  const router = Router();

  router.get(
    '/',
    requireAuth,
    asyncHandler((req, res) => {
      const q = req.query;
      const memberIdRaw = typeof q.memberId === 'string' && q.memberId ? Number(q.memberId) : undefined;
      if (memberIdRaw !== undefined && (!Number.isInteger(memberIdRaw) || memberIdRaw <= 0)) {
        throw new HttpError(400, 'Ungültige memberId');
      }
      const list = evaluation.listInspections({
        memberId: memberIdRaw,
        unit: typeof q.unit === 'string' ? q.unit : undefined,
        from: typeof q.from === 'string' && q.from ? q.from : undefined,
        to: typeof q.to === 'string' && q.to ? q.to : undefined,
      });
      res.json(list);
    }),
  );

  router.get(
    '/audit',
    requireRole('admin'),
    asyncHandler((_req, res) => {
      const rows = db
        .prepare(`
          SELECT id, actor_user_id, actor_name, action, entity_type, entity_id, details_json, created_at
          FROM audit_logs
          ORDER BY id DESC
          LIMIT 100
        `)
        .all() as unknown as AuditLogEntry[];
      res.json(
        rows.map((r) => ({
          ...r,
          id: Number(r.id),
          actor_user_id: r.actor_user_id !== null ? Number(r.actor_user_id) : null,
          entity_id: r.entity_id !== null ? Number(r.entity_id) : null,
        })),
      );
    }),
  );

  router.post(
    '/',
    requireRole('admin', 'inspector'),
    asyncHandler((req: AuthRequest, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const memberId = Number(body.member_id);
      if (!Number.isInteger(memberId) || memberId <= 0) {
        throw new HttpError(400, 'Gültige member_id ist erforderlich');
      }

      const today = getTodayIsoDate();
      const inspectedAt =
        body.inspected_at !== undefined && String(body.inspected_at).trim()
          ? String(body.inspected_at).trim()
          : today;
      if (!isValidIsoDate(inspectedAt)) {
        throw new HttpError(400, 'inspected_at muss im Format YYYY-MM-DD sein');
      }
      if (inspectedAt > today) {
        throw new HttpError(400, 'Kontrolldatum darf nicht in der Zukunft liegen');
      }

      const resultRaw = String(body.result ?? 'ok').trim() as InspectionResult;
      if (resultRaw !== 'ok' && resultRaw !== 'issue') {
        throw new HttpError(400, 'result muss "ok" oder "issue" sein');
      }

      const checkedEuCard =
        body.checked_eu_card !== undefined ? Boolean(body.checked_eu_card) : true;
      const checkedFwLicense = Boolean(body.checked_fw_license);
      const checkedRestrictions = Boolean(body.checked_restrictions);

      const parsedRenewals = parseLicenseRenewalsInput(body.license_renewals);
      const parsedCardExpiry = parseCardExpiryInput(body.card_expires_at);
      const notesRaw =
        body.notes !== undefined && body.notes !== null ? String(body.notes).trim() : '';
      const now = new Date().toISOString();

      let createdId = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const member = db
          .prepare(
            'SELECT id, first_name, last_name, unit, card_issued_at, card_expires_at FROM members WHERE id = ?',
          )
          .get(memberId) as unknown as MemberRenewalRow | undefined;
        if (!member) {
          throw new HttpError(404, 'Kamerad nicht gefunden');
        }

        const existingLicenses =
          parsedRenewals.length > 0
            ? (db
                .prepare(
                  'SELECT license_class, issued_at, expires_at FROM member_licenses WHERE member_id = ?',
                )
                .all(memberId) as unknown as MemberLicenseRow[])
            : [];

        const appliedChanges = resolveExpiryChanges(
          member,
          existingLicenses,
          parsedRenewals,
          parsedCardExpiry,
        );

        const renewalSummary = formatExpiryChangesSummary(appliedChanges);
        const notes =
          notesRaw && renewalSummary
            ? `${notesRaw}\n${renewalSummary}`
            : notesRaw || renewalSummary || null;

        const licenseChanges = appliedChanges.filter((c) => c.kind === 'license');
        const cardChange = appliedChanges.find((c) => c.kind === 'card') ?? null;

        if (licenseChanges.length > 0) {
          const updateLicStmt = db.prepare(
            'UPDATE member_licenses SET expires_at = ? WHERE member_id = ? AND license_class = ?',
          );
          for (const change of licenseChanges) {
            const resUpdate = updateLicStmt.run(
              change.new_expires_at,
              memberId,
              change.license_class!,
            );
            if (Number(resUpdate.changes) === 0) {
              throw new HttpError(
                409,
                `Führerscheinklasse ${change.license_class} konnte nicht aktualisiert werden`,
              );
            }
          }
        }

        if (cardChange) {
          const resCard = db
            .prepare('UPDATE members SET card_expires_at = ?, updated_at = ? WHERE id = ?')
            .run(cardChange.new_expires_at, now, memberId);
          if (Number(resCard.changes) === 0) {
            throw new HttpError(404, 'Kamerad nicht gefunden');
          }
        } else if (licenseChanges.length > 0) {
          db.prepare('UPDATE members SET updated_at = ? WHERE id = ?').run(now, memberId);
        }

        const insertRes = db
          .prepare(`
            INSERT INTO inspections (
              member_id, inspected_at, inspector_user_id, inspector_name, result, notes,
              checked_eu_card, checked_fw_license, checked_restrictions, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            memberId,
            inspectedAt,
            req.user!.id,
            req.user!.display_name,
            resultRaw,
            notes,
            checkedEuCard ? 1 : 0,
            checkedFwLicense ? 1 : 0,
            checkedRestrictions ? 1 : 0,
            now,
          );

        createdId = Number(insertRes.lastInsertRowid);
        const auditRenewals = appliedChanges.map((c) => ({
          target: c.target,
          old_expires_at: c.old_expires_at,
          new_expires_at: c.new_expires_at,
          direction: c.direction,
        }));

        writeAuditLog(db, {
          actorUserId: req.user!.id,
          actorName: req.user!.display_name,
          action: 'create_inspection',
          entityType: 'inspection',
          entityId: createdId,
          details: {
            member_id: memberId,
            inspected_at: inspectedAt,
            result: resultRaw,
            checked_eu_card: checkedEuCard,
            checked_fw_license: checkedFwLicense,
            checked_restrictions: checkedRestrictions,
            ...(auditRenewals.length > 0 ? { renewals: auditRenewals } : {}),
          },
        });

        if (auditRenewals.length > 0) {
          const hasOnlyAdjustments = appliedChanges.every((c) => c.direction === 'adjusted');
          writeAuditLog(db, {
            actorUserId: req.user!.id,
            actorName: req.user!.display_name,
            action: hasOnlyAdjustments ? 'adjust_license_expiry' : 'renew_licenses',
            entityType: 'member',
            entityId: memberId,
            details: {
              inspection_id: createdId,
              renewals: auditRenewals,
            },
          });
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }

      const createdRow = db
        .prepare(`
          SELECT i.*, m.first_name AS member_first_name, m.last_name AS member_last_name, m.unit AS member_unit
          FROM inspections i
          JOIN members m ON m.id = i.member_id
          WHERE i.id = ?
        `)
        .get(createdId) as unknown as InspectionRowWithMember;

      res.status(201).json(toInspectionDto(createdRow));
    }),
  );

  router.post(
    '/:id/cancel',
    requireRole('admin'),
    asyncHandler((req: AuthRequest, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new HttpError(400, 'Ungültige Kontroll-ID');
      }

      const existing = db
        .prepare('SELECT id, member_id, cancelled_at FROM inspections WHERE id = ?')
        .get(id) as { id: number; member_id: number; cancelled_at: string | null } | undefined;
      if (!existing) {
        throw new HttpError(404, 'Kontrolle nicht gefunden');
      }
      if (existing.cancelled_at !== null) {
        throw new HttpError(400, 'Kontrolle wurde bereits storniert');
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const reason = String(body.reason ?? body.cancel_reason ?? '').trim();
      if (!reason) {
        throw new HttpError(400, 'Ein Stornierungsgrund ist erforderlich');
      }

      const now = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`
          UPDATE inspections
          SET cancelled_at = ?, cancelled_by_name = ?, cancel_reason = ?
          WHERE id = ?
        `).run(now, req.user!.display_name, reason, id);

        writeAuditLog(db, {
          actorUserId: req.user!.id,
          actorName: req.user!.display_name,
          action: 'cancel_inspection',
          entityType: 'inspection',
          entityId: id,
          details: { member_id: Number(existing.member_id), reason },
        });
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }

      const updatedRow = db
        .prepare(`
          SELECT i.*, m.first_name AS member_first_name, m.last_name AS member_last_name, m.unit AS member_unit
          FROM inspections i
          JOIN members m ON m.id = i.member_id
          WHERE i.id = ?
        `)
        .get(id) as unknown as InspectionRowWithMember;

      res.json(toInspectionDto(updatedRow));
    }),
  );

  router.delete(
    '/:id',
    requireRole('admin'),
    asyncHandler((_req, res) => {
      res.status(405).json({
        error:
          'Kontrollen können aus Revisionsgründen nicht gelöscht werden. Bitte stornieren Sie den Eintrag.',
      });
    }),
  );

  return router;
}
