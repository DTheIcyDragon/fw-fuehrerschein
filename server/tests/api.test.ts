import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { addMonthsIso, getTodayIsoDate } from '../../shared/licenseRules.js';
import type {
  AppSettingsPublic,
  AuditLogEntry,
  EvaluatedMember,
  EvaluatedVehicle,
  Inspection,
  MemberVehicleSummary,
  NotificationLogEntry,
  PublicUser,
} from '../../shared/types.js';
import { createApp } from '../src/app.js';

class CookieClient {
  private cookies = new Map<string, string>();

  constructor(private readonly baseUrl: string) {}

  private updateCookies(res: Response): void {
    const setCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [];
    for (const raw of setCookies) {
      const firstPart = raw.split(';', 1)[0];
      const eqIdx = firstPart.indexOf('=');
      if (eqIdx === -1) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      if (!value) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  private cookieHeader(): string | undefined {
    if (this.cookies.size === 0) return undefined;
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async request(
    method: string,
    urlPath: string,
    body?: unknown,
    contentType?: string,
  ): Promise<{ status: number; headers: Headers; buffer: Buffer }> {
    const headers: Record<string, string> = {};
    const cookie = this.cookieHeader();
    if (cookie) {
      headers.Cookie = cookie;
    }
    let rawBody: string | Uint8Array | undefined;
    if (body !== undefined) {
      if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
        headers['Content-Type'] = contentType ?? 'application/octet-stream';
        rawBody = new Uint8Array(body);
      } else {
        headers['Content-Type'] = contentType ?? 'application/json';
        rawBody = JSON.stringify(body);
      }
    }

    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      method,
      headers,
      body: rawBody,
    });
    this.updateCookies(res);
    const buffer = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, buffer };
  }

  async json<T = unknown>(
    method: string,
    urlPath: string,
    body?: unknown,
  ): Promise<{ status: number; headers: Headers; data: T }> {
    const res = await this.request(method, urlPath, body);
    const text = res.buffer.toString('utf8');
    const data = text ? (JSON.parse(text) as T) : (undefined as T);
    return { status: res.status, headers: res.headers, data };
  }
}

async function startTestApp(): Promise<{
  baseUrl: string;
  dataDir: string;
  cleanup: () => Promise<void>;
}> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-app-test-'));
  const { app, close } = createApp({ dataDir, enableScheduler: false });

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const cleanup = async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  return { baseUrl, dataDir, cleanup };
}

test('End-to-End API: Auth/Roles, Members/Licenses/Inspections/Vehicles, CSV, PDF, iCal, JMAP, Backup/Restore', async (t) => {
  const { baseUrl, cleanup } = await startTestApp();
  t.after(async () => {
    await cleanup();
  });

  const anonClient = new CookieClient(baseUrl);
  const adminClient = new CookieClient(baseUrl);
  const inspectorClient = new CookieClient(baseUrl);
  const viewerClient = new CookieClient(baseUrl);

  const today = getTodayIsoDate();
  const futureDate = addMonthsIso(today, 36);
  const pastDate = addMonthsIso(today, -6);

  // =========================================================================
  // 1. Setup, Auth & Rollen
  // =========================================================================
  let adminUser!: PublicUser;

  await t.test('1. Setup, Auth & Rollenberechtigungen', async () => {
    const health = await anonClient.json<{ status: string }>('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.status, 'ok');
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');

    const unauthMembers = await anonClient.json('GET', '/api/members');
    assert.equal(unauthMembers.status, 401);

    const statusBefore = await anonClient.json<{
      needsSetup: boolean;
      user: PublicUser | null;
      departmentName: string;
    }>('GET', '/api/auth/status');
    assert.equal(statusBefore.status, 200);
    assert.equal(statusBefore.data.needsSetup, true);
    assert.equal(statusBefore.data.user, null);

    const setupRes = await adminClient.json<{
      user: PublicUser;
      departmentName: string;
    }>('POST', '/api/auth/setup', {
      department_name: 'FF Musterstadt',
      inspection_interval_months: 6,
      username: 'admin',
      display_name: 'Kommandant Admin',
      email: 'admin@feuerwehr.local',
      password: 'admin-password',
    });
    assert.equal(setupRes.status, 201);
    assert.equal(setupRes.data.user.role, 'admin');
    assert.equal(setupRes.data.departmentName, 'FF Musterstadt');
    adminUser = setupRes.data.user;

    const statusAfter = await adminClient.json<{
      needsSetup: boolean;
      user: PublicUser | null;
    }>('GET', '/api/auth/status');
    assert.equal(statusAfter.status, 200);
    assert.equal(statusAfter.data.needsSetup, false);
    assert.equal(statusAfter.data.user?.username, 'admin');

    const secondSetup = await anonClient.json('POST', '/api/auth/setup', {
      username: 'hacker',
      password: 'password123',
    });
    assert.ok(secondSetup.status === 403 || secondSetup.status === 400);

    // Create inspector and viewer
    const createInspector = await adminClient.json<PublicUser>('POST', '/api/users', {
      username: 'pruefer',
      display_name: 'Gerätewart Prüfer',
      email: 'pruefer@feuerwehr.local',
      password: 'pruefer-password',
      role: 'inspector',
    });
    assert.equal(createInspector.status, 201);
    assert.equal(createInspector.data.role, 'inspector');

    const createViewer = await adminClient.json<PublicUser>('POST', '/api/users', {
      username: 'leser',
      display_name: 'Nur Lesen',
      email: 'leser@feuerwehr.local',
      password: 'leser-password',
      role: 'viewer',
    });
    assert.equal(createViewer.status, 201);
    assert.equal(createViewer.data.role, 'viewer');

    // Login as admin, inspector, viewer
    const adminLogin = await adminClient.json<{ user: PublicUser }>('POST', '/api/auth/login', {
      username: 'admin',
      password: 'admin-password',
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.data.user.role, 'admin');

    const inspLogin = await inspectorClient.json<{ user: PublicUser }>('POST', '/api/auth/login', {
      username: 'pruefer',
      password: 'pruefer-password',
    });
    assert.equal(inspLogin.status, 200);
    assert.equal(inspLogin.data.user.role, 'inspector');

    const viewerLogin = await viewerClient.json<{ user: PublicUser }>('POST', '/api/auth/login', {
      username: 'leser',
      password: 'leser-password',
    });
    assert.equal(viewerLogin.status, 200);
    assert.equal(viewerLogin.data.user.role, 'viewer');

    // Last active admin must NOT be deleted, deactivated, or demoted
    const delLastAdmin = await adminClient.json('DELETE', `/api/users/${adminUser.id}`);
    assert.equal(delLastAdmin.status, 400);

    const deactivateLastAdmin = await adminClient.json('PUT', `/api/users/${adminUser.id}`, {
      active: false,
    });
    assert.equal(deactivateLastAdmin.status, 400);

    const demoteLastAdmin = await adminClient.json('PUT', `/api/users/${adminUser.id}`, {
      role: 'inspector',
    });
    assert.equal(demoteLastAdmin.status, 400);

    // viewer gets 403 on write endpoints
    assert.equal(
      (await viewerClient.json('POST', '/api/members', { first_name: 'A', last_name: 'B' })).status,
      403,
    );
    assert.equal(
      (await viewerClient.json('PUT', '/api/members/1', { first_name: 'A' })).status,
      403,
    );
    assert.equal((await viewerClient.json('DELETE', '/api/members/1')).status, 403);
    assert.equal(
      (await viewerClient.json('POST', '/api/inspections', { member_id: 1, result: 'ok' })).status,
      403,
    );
    assert.equal(
      (await viewerClient.json('POST', '/api/vehicles', { name: 'LF', required_classes: ['B'] })).status,
      403,
    );
    assert.equal((await viewerClient.json('PUT', '/api/settings', { department_name: 'X' })).status, 403);

    // Password < 8 chars must be rejected
    const shortUserRes = await adminClient.json('POST', '/api/users', {
      username: 'shortpw',
      display_name: 'Short PW',
      password: 'short77',
      role: 'viewer',
    });
    assert.equal(shortUserRes.status, 400);

    // /change-password invalidates other sessions + login rate limiter returns 429
    const rateUserRes = await adminClient.json<PublicUser>('POST', '/api/users', {
      username: 'ratetest',
      display_name: 'Rate Test',
      password: 'password1234',
      role: 'viewer',
    });
    assert.equal(rateUserRes.status, 201);

    const clientA = new CookieClient(baseUrl);
    const clientB = new CookieClient(baseUrl);
    assert.equal(
      (await clientA.json('POST', '/api/auth/login', { username: 'ratetest', password: 'password1234' })).status,
      200,
    );
    assert.equal(
      (await clientB.json('POST', '/api/auth/login', { username: 'ratetest', password: 'password1234' })).status,
      200,
    );
    assert.equal((await clientB.json('GET', '/api/auth/me')).status, 200);

    // Password < 8 chars rejected on /change-password
    assert.equal(
      (
        await clientA.json('POST', '/api/auth/change-password', {
          currentPassword: 'password1234',
          newPassword: 'short77',
        })
      ).status,
      400,
    );

    const changePwRes = await clientA.json('POST', '/api/auth/change-password', {
      currentPassword: 'password1234',
      newPassword: 'newpassword123',
    });
    assert.equal(changePwRes.status, 200);
    assert.equal((await clientA.json('GET', '/api/auth/me')).status, 200);
    assert.equal((await clientB.json('GET', '/api/auth/me')).status, 401);

    // Admin password reset via PUT /api/users/:id also invalidates existing sessions
    const adminResetRes = await adminClient.json('PUT', `/api/users/${rateUserRes.data.id}`, {
      password: 'adminreset123',
    });
    assert.equal(adminResetRes.status, 200);
    assert.equal((await clientA.json('GET', '/api/auth/me')).status, 401);

    // 10 failed login attempts -> 11th returns 429
    for (let i = 0; i < 10; i++) {
      const failRes = await anonClient.json('POST', '/api/auth/login', {
        username: 'ratetest',
        password: 'wrong-password',
      });
      assert.equal(failRes.status, 401);
    }
    const lockedRes = await anonClient.json('POST', '/api/auth/login', {
      username: 'ratetest',
      password: 'wrong-password',
    });
    assert.equal(lockedRes.status, 429);

    // inspector cannot access settings or create vehicles, nor delete members
    assert.equal((await inspectorClient.json('GET', '/api/settings')).status, 403);
    assert.equal((await inspectorClient.json('PUT', '/api/settings', { department_name: 'X' })).status, 403);
    assert.equal(
      (
        await inspectorClient.json('POST', '/api/vehicles', {
          name: 'TLF',
          required_classes: ['C1'],
        })
      ).status,
      403,
    );
  });

  // =========================================================================
  // 2. Kameraden, Führerscheine, Kontrollen & Fahrzeuge
  // =========================================================================
  let memberGreen!: EvaluatedMember;
  let memberYellow78!: EvaluatedMember;
  let memberRedExpired!: EvaluatedMember;
  let memberRedBan!: EvaluatedMember;
  let testVehicle!: EvaluatedVehicle;

  await t.test('2. Kameraden, Führerscheine, Kontrollen & Fahrzeug-3-Stufen-Ampel', async () => {
    // Inspector creates green candidate (starts yellow due to missing inspection)
    const createGreen = await inspectorClient.json<EvaluatedMember>('POST', '/api/members', {
      first_name: 'Anna',
      last_name: 'Gruen',
      personnel_number: '101',
      unit: 'Löschzug 1',
      email: 'anna@feuerwehr.local',
      status: 'active',
      license_number: 'B0101',
      card_issued_at: pastDate,
      card_expires_at: futureDate,
      global_key_numbers: [],
      licenses: [
        { license_class: 'B', issued_at: addMonthsIso(today, -36), expires_at: null, key_numbers: [] },
        { license_class: 'FW_750', issued_at: pastDate, expires_at: null, key_numbers: [] },
      ],
    });
    assert.equal(createGreen.status, 201);
    assert.equal(createGreen.data.evaluation.overallStatus, 'yellow');
    assert.equal(createGreen.data.evaluation.inspection.lastInspectedAt, null);

    // Inspector updates member (add phone & note)
    const updateGreen = await inspectorClient.json<EvaluatedMember>(
      'PUT',
      `/api/members/${createGreen.data.id}`,
      { phone: '0171-111111', notes: 'Aktualisiert durch Prüfer' },
    );
    assert.equal(updateGreen.status, 200);
    assert.equal(updateGreen.data.phone, '0171-111111');
    assert.equal(updateGreen.data.licenses.length, 2);

    // Record inspection -> status switches to green, protocol retrievable
    const inspRes = await inspectorClient.json<Inspection>('POST', '/api/inspections', {
      member_id: createGreen.data.id,
      inspected_at: today,
      result: 'ok',
      notes: 'Originalkarte vorgelegt',
    });
    assert.equal(inspRes.status, 201);
    assert.equal(inspRes.data.inspector_name, 'Gerätewart Prüfer');

    const getGreen = await viewerClient.json<EvaluatedMember>(
      'GET',
      `/api/members/${createGreen.data.id}`,
    );
    assert.equal(getGreen.status, 200);
    assert.equal(getGreen.data.evaluation.overallStatus, 'green');
    memberGreen = getGreen.data;

    const inspList = await viewerClient.json<Inspection[]>(
      'GET',
      `/api/inspections?memberId=${memberGreen.id}`,
    );
    assert.equal(inspList.status, 200);
    assert.equal(inspList.data.length, 1);
    assert.equal(inspList.data[0].notes, 'Originalkarte vorgelegt');

    // Date validation (#9): future inspection or ban_from > ban_until -> 400
    const futureInspRes = await inspectorClient.json('POST', '/api/inspections', {
      member_id: memberGreen.id,
      inspected_at: addMonthsIso(today, 1),
      result: 'ok',
    });
    assert.equal(futureInspRes.status, 400);

    const invalidBanMember = await adminClient.json('POST', '/api/members', {
      first_name: 'Bad',
      last_name: 'BanRange',
      status: 'active',
      ban_active: true,
      ban_from: futureDate,
      ban_until: pastDate,
    });
    assert.equal(invalidBanMember.status, 400);

    // Inspection cancel & audit log (#3): DELETE -> 405, POST /:id/cancel -> 200, GET /audit
    const tempInspRes = await inspectorClient.json<Inspection>('POST', '/api/inspections', {
      member_id: memberGreen.id,
      inspected_at: today,
      result: 'issue',
      notes: 'Versehentlich erfasst',
      checked_eu_card: true,
      checked_fw_license: true,
      checked_restrictions: true,
    });
    assert.equal(tempInspRes.status, 201);
    assert.equal(tempInspRes.data.checked_eu_card, true);
    assert.equal(tempInspRes.data.checked_fw_license, true);
    assert.equal(tempInspRes.data.checked_restrictions, true);

    const delInspRes = await adminClient.json('DELETE', `/api/inspections/${tempInspRes.data.id}`);
    assert.equal(delInspRes.status, 405);

    const cancelMissingReason = await adminClient.json(
      'POST',
      `/api/inspections/${tempInspRes.data.id}/cancel`,
      { reason: '   ' },
    );
    assert.equal(cancelMissingReason.status, 400);

    const cancelInspRes = await adminClient.json<Inspection>(
      'POST',
      `/api/inspections/${tempInspRes.data.id}/cancel`,
      { reason: 'Fehleintrag im Test' },
    );
    assert.equal(cancelInspRes.status, 200);
    assert.ok(cancelInspRes.data.cancelled_at);
    assert.equal(cancelInspRes.data.cancel_reason, 'Fehleintrag im Test');

    // Cancelled issue inspection must NOT turn memberGreen red
    const greenAfterCancel = await viewerClient.json<EvaluatedMember>(
      'GET',
      `/api/members/${memberGreen.id}`,
    );
    assert.equal(greenAfterCancel.data.evaluation.overallStatus, 'green');

    const auditRes = await adminClient.json<AuditLogEntry[]>('GET', '/api/inspections/audit');
    assert.equal(auditRes.status, 200);
    assert.ok(
      auditRes.data.some(
        (a) => a.action === 'cancel_inspection' && a.entity_id === tempInspRes.data.id,
      ),
    );

    // Member with key number 78 (automatic restriction) + valid C1
    const createYellow78 = await adminClient.json<EvaluatedMember>('POST', '/api/members', {
      first_name: 'Bernd',
      last_name: 'Automatik',
      personnel_number: '102',
      unit: 'Löschzug 1',
      email: 'bernd@feuerwehr.local',
      status: 'active',
      card_expires_at: futureDate,
      global_key_numbers: ['78'],
      licenses: [
        { license_class: 'B', issued_at: addMonthsIso(today, -36), expires_at: null, key_numbers: ['78'] },
        { license_class: 'C1', issued_at: pastDate, expires_at: futureDate, key_numbers: [] },
      ],
    });
    assert.equal(createYellow78.status, 201);
    await inspectorClient.json('POST', '/api/inspections', {
      member_id: createYellow78.data.id,
      inspected_at: today,
      result: 'ok',
    });
    memberYellow78 = (
      await adminClient.json<EvaluatedMember>('GET', `/api/members/${createYellow78.data.id}`)
    ).data;
    assert.equal(memberYellow78.evaluation.overallStatus, 'green');
    assert.ok(memberYellow78.global_key_numbers.includes('78'));

    // Member with C1 expiring soon (within 90d warn window) -> yellow on manual vehicle
    const soonExpiringDate = addMonthsIso(today, 1);
    const createYellowExpiring = await adminClient.json<EvaluatedMember>('POST', '/api/members', {
      first_name: 'Berta',
      last_name: 'BaldAblauf',
      personnel_number: '105',
      unit: 'Löschzug 1',
      status: 'active',
      card_expires_at: futureDate,
      licenses: [
        { license_class: 'B', issued_at: addMonthsIso(today, -36), expires_at: null, key_numbers: [] },
        { license_class: 'C1', issued_at: pastDate, expires_at: soonExpiringDate, key_numbers: [] },
      ],
    });
    assert.equal(createYellowExpiring.status, 201);
    await inspectorClient.json('POST', '/api/inspections', {
      member_id: createYellowExpiring.data.id,
      inspected_at: today,
      result: 'ok',
    });

    // Member with CE + key 79 (#2: covers C1/C1E, NOT C or unrestricted CE)
    const createCe79 = await adminClient.json<EvaluatedMember>('POST', '/api/members', {
      first_name: 'Gustav',
      last_name: 'Besitzstand',
      personnel_number: '106',
      unit: 'Löschzug 1',
      status: 'active',
      card_expires_at: futureDate,
      licenses: [
        { license_class: 'B', issued_at: addMonthsIso(today, -36), expires_at: null, key_numbers: [] },
        { license_class: 'CE', issued_at: addMonthsIso(today, -36), expires_at: futureDate, key_numbers: ['79'] },
      ],
    });
    assert.equal(createCe79.status, 201);
    await inspectorClient.json('POST', '/api/inspections', {
      member_id: createCe79.data.id,
      inspected_at: today,
      result: 'ok',
    });

    // Member with expired C1 class
    const createRedExpired = await adminClient.json<EvaluatedMember>('POST', '/api/members', {
      first_name: 'Clara',
      last_name: 'Abgelaufen',
      personnel_number: '103',
      unit: 'Löschzug 1',
      status: 'active',
      card_expires_at: futureDate,
      licenses: [
        { license_class: 'B', issued_at: pastDate, expires_at: null, key_numbers: [] },
        { license_class: 'C1', issued_at: pastDate, expires_at: pastDate, key_numbers: [] },
      ],
    });
    assert.equal(createRedExpired.status, 201);
    await inspectorClient.json('POST', '/api/inspections', {
      member_id: createRedExpired.data.id,
      inspected_at: today,
      result: 'ok',
    });
    memberRedExpired = (
      await adminClient.json<EvaluatedMember>('GET', `/api/members/${createRedExpired.data.id}`)
    ).data;
    assert.equal(memberRedExpired.evaluation.overallStatus, 'red');

    // Member with valid FW_750 + active driving ban
    const createRedBan = await adminClient.json<EvaluatedMember>('POST', '/api/members', {
      first_name: 'Dieter',
      last_name: 'Fahrverbot',
      personnel_number: '104',
      unit: 'Löschzug 2',
      status: 'active',
      card_expires_at: futureDate,
      ban_active: true,
      ban_from: addMonthsIso(today, -1),
      ban_until: addMonthsIso(today, 1),
      ban_reason: '1 Monat Fahrverbot',
      licenses: [{ license_class: 'FW_750', issued_at: pastDate, expires_at: null, key_numbers: [] }],
    });
    assert.equal(createRedBan.status, 201);
    await inspectorClient.json('POST', '/api/inspections', {
      member_id: createRedBan.data.id,
      inspected_at: today,
      result: 'ok',
    });
    memberRedBan = (
      await adminClient.json<EvaluatedMember>('GET', `/api/members/${createRedBan.data.id}`)
    ).data;
    assert.equal(memberRedBan.evaluation.banCurrentlyActive, true);
    assert.equal(memberRedBan.evaluation.overallStatus, 'red');

    // Manual vehicle requiring ['C1', 'FW_750'] -> check 3-tier traffic light + SZ 78 = red (#1)
    const createVehicle = await adminClient.json<EvaluatedVehicle>('POST', '/api/vehicles', {
      name: 'TSF-W',
      call_sign: 'Florian Muster 44',
      license_plate: 'MS-FW 44',
      unit: 'Löschzug 1',
      required_classes: ['C1', 'FW_750'],
      is_automatic: false,
    });
    assert.equal(createVehicle.status, 201);
    testVehicle = createVehicle.data;

    const byId = new Map(testVehicle.drivers.map((d) => [d.memberId, d]));
    assert.equal(byId.get(memberGreen.id)?.status, 'green');
    assert.equal(byId.get(createYellowExpiring.data.id)?.status, 'yellow');
    assert.equal(byId.get(memberYellow78.id)?.status, 'red');
    assert.ok(byId.get(memberYellow78.id)?.reasons.some((r) => r.includes('78')));
    assert.equal(byId.get(createCe79.data.id)?.status, 'green');
    assert.equal(byId.get(memberRedExpired.id)?.status, 'red');
    assert.equal(byId.get(memberRedBan.id)?.status, 'red');

    // Automatic vehicle with requires_briefing (#1, #17, #19)
    const autoVehicleRes = await adminClient.json<EvaluatedVehicle>('POST', '/api/vehicles', {
      name: 'MTW Automatik',
      call_sign: 'Florian Muster 19',
      unit: 'Löschzug 1',
      required_classes: ['B'],
      is_automatic: true,
      requires_briefing: true,
    });
    assert.equal(autoVehicleRes.status, 201);
    const autoById = new Map(autoVehicleRes.data.drivers.map((d) => [d.memberId, d]));
    // On automatic vehicle, SZ 78 is NOT red (yellow here only because briefing missing)
    assert.notEqual(autoById.get(memberYellow78.id)?.status, 'red');

    const beforeBriefing = await viewerClient.json<MemberVehicleSummary[]>(
      'GET',
      `/api/members/${memberGreen.id}/vehicles`,
    );
    assert.equal(beforeBriefing.status, 200);
    const mtvBefore = beforeBriefing.data.find((v) => v.vehicleId === autoVehicleRes.data.id);
    assert.ok(mtvBefore);
    assert.equal(mtvBefore.isBriefed, false);
    assert.equal(mtvBefore.status, 'yellow');
    assert.ok(mtvBefore.reasons.some((r) => r.includes('Einweisung')));

    const putBriefing = await inspectorClient.json<EvaluatedMember>(
      'PUT',
      `/api/members/${memberGreen.id}/briefings`,
      { vehicleIds: [autoVehicleRes.data.id] },
    );
    assert.equal(putBriefing.status, 200);
    assert.ok(putBriefing.data.briefed_vehicle_ids.includes(autoVehicleRes.data.id));

    const afterBriefing = await viewerClient.json<MemberVehicleSummary[]>(
      'GET',
      `/api/members/${memberGreen.id}/vehicles`,
    );
    assert.equal(afterBriefing.status, 200);
    const mtvAfter = afterBriefing.data.find((v) => v.vehicleId === autoVehicleRes.data.id);
    assert.ok(mtvAfter);
    assert.equal(mtvAfter.isBriefed, true);
    assert.equal(mtvAfter.status, 'green');

    // CE 79 must NOT cover C or unrestricted CE (#2)
    const heavyVehicleC = await adminClient.json<EvaluatedVehicle>('POST', '/api/vehicles', {
      name: 'HLF 20 (C)',
      required_classes: ['C'],
      is_automatic: true,
    });
    assert.equal(heavyVehicleC.status, 201);
    assert.equal(
      heavyVehicleC.data.drivers.some((d) => d.memberId === createCe79.data.id),
      false,
    );

    const heavyVehicleCE = await adminClient.json<EvaluatedVehicle>('POST', '/api/vehicles', {
      name: 'AB-Rüst (CE)',
      required_classes: ['CE'],
      is_automatic: true,
    });
    assert.equal(heavyVehicleCE.status, 201);
    assert.equal(
      heavyVehicleCE.data.drivers.some((d) => d.memberId === createCe79.data.id),
      false,
    );

    // Summary mode omits drivers array while preserving exact counts; :id lazy-loads drivers
    const summaryRes = await viewerClient.json<EvaluatedVehicle[]>('GET', '/api/vehicles?summary=1');
    assert.equal(summaryRes.status, 200);
    const summaryVehicle = summaryRes.data.find((v) => v.id === testVehicle.id);
    assert.ok(summaryVehicle);
    assert.equal(summaryVehicle.drivers.length, 0);
    assert.ok(summaryVehicle.counts.total >= 4);

    const detailVehicle = await viewerClient.json<EvaluatedVehicle>(
      'GET',
      `/api/vehicles/${testVehicle.id}`,
    );
    assert.equal(detailVehicle.status, 200);
    assert.equal(detailVehicle.data.drivers.length, summaryVehicle.counts.total);
  });

  // =========================================================================
  // 3. CSV Export & Import Roundtrip
  // =========================================================================
  await t.test('3. CSV Export & Import Roundtrip', async () => {
    // Formula injection neutralization (#6)
    const formulaMember = await adminClient.json<EvaluatedMember>('POST', '/api/members', {
      first_name: 'Formula',
      last_name: '-Minus',
      personnel_number: '+999',
      unit: '=CMD()',
      license_number: '@LIC',
      status: 'active',
    });
    assert.equal(formulaMember.status, 201);

    const expRes = await viewerClient.request('GET', '/api/export/members.csv');
    assert.equal(expRes.status, 200);
    // Check UTF-8 BOM (EF BB BF)
    assert.equal(expRes.buffer[0], 0xef);
    assert.equal(expRes.buffer[1], 0xbb);
    assert.equal(expRes.buffer[2], 0xbf);
    const csvText = expRes.buffer.subarray(3).toString('utf8');
    assert.ok(csvText.includes(';'));
    assert.ok(csvText.includes('Anna;Gruen'));
    assert.ok(csvText.includes('FW_750'));
    assert.ok(csvText.includes("'+999"));
    assert.ok(csvText.includes("'-Minus"));
    assert.ok(csvText.includes("'=CMD()"));
    assert.ok(csvText.includes("'@LIC"));

    await adminClient.json('DELETE', `/api/members/${formulaMember.data.id}`);

    const importCsv = [
      'Personalnummer;Vorname;Nachname;Einheit;Email;Status;Klassen',
      '205;Sabine;Importiert;Löschzug 2;sabine@feuerwehr.local;active;"B, C1:2029-05-01"',
    ].join('\r\n');

    const previewRes = await adminClient.json<{
      createCount: number;
      updateCount: number;
      errorCount: number;
      rows: Array<{ action: string; data: { first_name: string; licenses: Array<{ license_class: string; expires_at: string | null }> } }>;
    }>('POST', '/api/import/csv/preview', { csv: importCsv });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.data.createCount, 1);
    assert.equal(previewRes.data.errorCount, 0);

    const commitRes = await adminClient.json<{
      created: number;
      updated: number;
      total: number;
    }>('POST', '/api/import/csv/commit', { csv: importCsv });
    assert.equal(commitRes.status, 200);
    assert.equal(commitRes.data.created, 1);

    const searchImported = await adminClient.json<EvaluatedMember[]>(
      'GET',
      '/api/members?search=Importiert',
    );
    assert.equal(searchImported.status, 200);
    assert.equal(searchImported.data.length, 1);
    const sabine = searchImported.data[0];
    assert.equal(sabine.first_name, 'Sabine');
    assert.ok(sabine.licenses.some((l) => l.license_class === 'B'));
    assert.ok(
      sabine.licenses.some(
        (l) => l.license_class === 'C1' && l.expires_at === '2029-05-01',
      ),
    );
  });

  // =========================================================================
  // 4. PDF-Berichte
  // =========================================================================
  await t.test('4. PDF-Berichte (inspections, vehicles, members)', async () => {
    for (const endpoint of [
      '/api/reports/inspections.pdf',
      '/api/reports/vehicles.pdf',
      '/api/reports/members.pdf',
    ]) {
      const res = await viewerClient.request('GET', endpoint);
      assert.equal(res.status, 200, `${endpoint} should return 200`);
      assert.ok(
        res.headers.get('content-type')?.includes('application/pdf'),
        `${endpoint} should have application/pdf content-type`,
      );
      assert.equal(
        res.buffer.subarray(0, 5).toString('ascii'),
        '%PDF-',
        `${endpoint} should start with %PDF-`,
      );
      assert.ok(res.buffer.length > 500, `${endpoint} should not be empty`);
      const pageMatches = res.buffer.toString('latin1').match(/\/Type\s*\/Page\b/g) ?? [];
      assert.equal(
        pageMatches.length,
        1,
        `${endpoint} should fit on 1 page without blank footer pages`,
      );
    }
  });

  // =========================================================================
  // 5. iCal-Feed & Token-Rotation
  // =========================================================================
  await t.test('5. iCal-Feed & Token-Rotation', async () => {
    const authFeed = await viewerClient.request('GET', '/api/calendar.ics');
    assert.equal(authFeed.status, 200);
    assert.ok(authFeed.headers.get('content-type')?.includes('text/calendar'));
    const authIcs = authFeed.buffer.toString('utf8');
    assert.ok(authIcs.includes('BEGIN:VCALENDAR'));
    assert.ok(authIcs.includes('BEGIN:VEVENT'));
    assert.ok(authIcs.includes('END:VCALENDAR'));
    // Privacy (#8): license_number must NOT appear in iCal feed
    assert.ok(!authIcs.includes('B0101'));

    const settingsRes = await adminClient.json<AppSettingsPublic>('GET', '/api/settings');
    assert.equal(settingsRes.status, 200);
    const oldToken = settingsRes.data.ical_token;
    assert.ok(oldToken.length >= 16);

    const tokenFeed = await anonClient.request('GET', `/api/calendar/${oldToken}.ics`);
    assert.equal(tokenFeed.status, 200);
    const tokenIcs = tokenFeed.buffer.toString('utf8');
    assert.ok(tokenIcs.includes('BEGIN:VCALENDAR'));
    assert.ok(tokenIcs.includes('BEGIN:VEVENT'));
    assert.ok(!tokenIcs.includes('B0101'));

    const invalidFeed = await anonClient.request('GET', '/api/calendar/invalid-token-999.ics');
    assert.ok(invalidFeed.status === 403 || invalidFeed.status === 404);

    const rotateRes = await adminClient.json<{ ical_token: string }>(
      'POST',
      '/api/settings/ical-token/rotate',
    );
    assert.equal(rotateRes.status, 200);
    const newToken = rotateRes.data.ical_token;
    assert.ok(newToken && newToken !== oldToken);

    const oldAfterRotate = await anonClient.request('GET', `/api/calendar/${oldToken}.ics`);
    assert.ok(oldAfterRotate.status === 403 || oldAfterRotate.status === 404);

    const newAfterRotate = await anonClient.request('GET', `/api/calendar/${newToken}.ics`);
    assert.equal(newAfterRotate.status, 200);
    assert.ok(newAfterRotate.buffer.toString('utf8').includes('BEGIN:VCALENDAR'));
  });

  // =========================================================================
  // 6. JMAP-Mail-Integration (Mock-Server) & Secret-Maskierung
  // =========================================================================
  await t.test('6. JMAP-Mail-Integration (Mock-Server) & Settings-Maskierung', async () => {
    const recorded: {
      sessionAuthHeaders: string[];
      apiAuthHeaders: string[];
      calledMethods: string[];
      createdEmails: Array<Record<string, unknown>>;
      createdSubmissions: Array<Record<string, unknown>>;
    } = {
      sessionAuthHeaders: [],
      apiAuthHeaders: [],
      calledMethods: [],
      createdEmails: [],
      createdSubmissions: [],
    };

    const jmapMockServer = http.createServer((req, res) => {
      const auth = req.headers.authorization ?? '';
      if (req.method === 'GET' && req.url === '/.well-known/jmap') {
        res.writeHead(302, { Location: '/jmap/session' });
        res.end();
        return;
      }

      if (req.method === 'GET' && req.url === '/jmap/session') {
        recorded.sessionAuthHeaders.push(auth);
        const port = (jmapMockServer.address() as AddressInfo).port;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            apiUrl: `http://127.0.0.1:${port}/jmap/api`,
            primaryAccounts: {
              'urn:ietf:params:jmap:mail': 'acc-fw',
              'urn:ietf:params:jmap:submission': 'acc-fw',
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && req.url === '/plain-text') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('hi 89.56.37.178');
        return;
      }

      if (req.method === 'POST' && req.url === '/jmap/api') {
        recorded.apiAuthHeaders.push(auth);
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            methodCalls: Array<[string, Record<string, unknown>, string]>;
          };

          const methodResponses: Array<[string, Record<string, unknown>, string]> = [];
          for (const [methodName, args, callId] of payload.methodCalls) {
            recorded.calledMethods.push(methodName);
            if (methodName === 'Identity/get') {
              methodResponses.push([
                'Identity/get',
                {
                  accountId: args.accountId,
                  list: [
                    {
                      id: 'id-fw-1',
                      email: 'kommandant@feuerwehr.local',
                      name: 'FF Musterstadt',
                    },
                  ],
                },
                callId,
              ]);
            } else if (methodName === 'Mailbox/query') {
              const filter = (args.filter ?? {}) as { role?: string };
              const ids = filter.role === 'drafts' ? ['mb-drafts'] : filter.role === 'sent' ? ['mb-sent'] : [];
              methodResponses.push(['Mailbox/query', { accountId: args.accountId, ids }, callId]);
            } else if (methodName === 'Email/set') {
              const create = (args.create ?? {}) as Record<string, Record<string, unknown>>;
              if (create.draft1) recorded.createdEmails.push(create.draft1);
              methodResponses.push([
                'Email/set',
                { accountId: args.accountId, created: { draft1: { id: 'email-123' } } },
                callId,
              ]);
            } else if (methodName === 'EmailSubmission/set') {
              const create = (args.create ?? {}) as Record<string, Record<string, unknown>>;
              if (create.sub1) recorded.createdSubmissions.push(create.sub1);
              methodResponses.push([
                'EmailSubmission/set',
                { accountId: args.accountId, created: { sub1: { id: 'sub-123' } } },
                callId,
              ]);
            } else {
              methodResponses.push(['error', { type: 'unknownMethod' }, callId]);
            }
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ methodResponses }));
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => jmapMockServer.listen(0, '127.0.0.1', resolve));
    const mockPort = (jmapMockServer.address() as AddressInfo).port;
    const sessionUrl = `http://127.0.0.1:${mockPort}/.well-known/jmap`;

    try {
      const secretToken = 'super-secret-jmap-token-123';
      const saveRes = await adminClient.json<AppSettingsPublic>('PUT', '/api/settings', {
        mail_provider: 'jmap',
        jmap: {
          sessionUrl,
          authType: 'bearer',
          token: secretToken,
          fromEmail: 'kommandant@feuerwehr.local',
          fromName: 'FF Musterstadt',
        },
      });
      assert.equal(saveRes.status, 200);
      assert.equal(saveRes.data.jmap.hasToken, true);
      assert.ok(!JSON.stringify(saveRes.data).includes(secretToken));

      const getSettingsRes = await adminClient.request('GET', '/api/settings');
      assert.equal(getSettingsRes.status, 200);
      const settingsText = getSettingsRes.buffer.toString('utf8');
      assert.ok(!settingsText.includes(secretToken), 'Klartext-Token darf nicht exponiert werden');
      const publicSettings = JSON.parse(settingsText) as AppSettingsPublic;
      assert.equal(publicSettings.jmap.hasToken, true);

      // SSRF protection (#5): http://127.0.0.1 is blocked by default
      delete process.env.ALLOW_INSECURE_JMAP_URLS;
      delete process.env.ALLOW_PRIVATE_JMAP_URLS;
      const blockedRes = await adminClient.json('POST', '/api/notifications/test', {
        toEmail: 'empfaenger@feuerwehr.local',
        override: {
          provider: 'jmap',
          jmap: {
            sessionUrl,
            authType: 'bearer',
            username: '',
            token: 'override-jmap-token-456',
            password: '',
            fromEmail: 'kommandant@feuerwehr.local',
            fromName: 'FF Musterstadt',
            accountId: '',
          },
        },
      });
      assert.ok(blockedRes.status >= 400);
      assert.equal(recorded.sessionAuthHeaders.length, 0);

      // Test mail with JMAP override (explicitly allow local HTTP mock for test only)
      const overrideToken = 'override-jmap-token-456';
      process.env.ALLOW_INSECURE_JMAP_URLS = 'true';
      process.env.ALLOW_PRIVATE_JMAP_URLS = 'true';
      let testMailRes!: { status: number; headers: Headers; data: { ok: boolean; message: string } };
      try {
        testMailRes = await adminClient.json<{ ok: boolean; message: string }>(
          'POST',
          '/api/notifications/test',
          {
            toEmail: 'empfaenger@feuerwehr.local',
            override: {
              provider: 'jmap',
              jmap: {
                sessionUrl,
                authType: 'bearer',
                username: '',
                token: overrideToken,
                password: '',
                fromEmail: 'kommandant@feuerwehr.local',
                fromName: 'FF Musterstadt',
                accountId: '',
              },
            },
          },
        );
      } finally {
        delete process.env.ALLOW_INSECURE_JMAP_URLS;
        delete process.env.ALLOW_PRIVATE_JMAP_URLS;
      }
      assert.equal(testMailRes.status, 200);
      assert.equal(testMailRes.data.ok, true);

      // Plain-text / non-JSON response yields clear error without leaking body
      process.env.ALLOW_INSECURE_JMAP_URLS = 'true';
      process.env.ALLOW_PRIVATE_JMAP_URLS = 'true';
      let plainRes!: { status: number; data: { error?: string } };
      try {
        plainRes = await adminClient.json<{ error?: string }>('POST', '/api/notifications/test', {
          toEmail: 'empfaenger@feuerwehr.local',
          override: {
            provider: 'jmap',
            jmap: {
              sessionUrl: `http://127.0.0.1:${mockPort}/plain-text`,
              authType: 'bearer',
              username: '',
              token: overrideToken,
              password: '',
              fromEmail: 'kommandant@feuerwehr.local',
              fromName: 'FF Musterstadt',
              accountId: '',
            },
          },
        });
      } finally {
        delete process.env.ALLOW_INSECURE_JMAP_URLS;
        delete process.env.ALLOW_PRIVATE_JMAP_URLS;
      }
      assert.equal(plainRes.status, 502);
      assert.ok(plainRes.data.error?.includes('kein gültiges JSON'));
      assert.ok(!plainRes.data.error?.includes('89.56.37.178'));

      assert.ok(recorded.sessionAuthHeaders.includes(`Bearer ${overrideToken}`));
      assert.ok(recorded.apiAuthHeaders.includes(`Bearer ${overrideToken}`));
      assert.deepEqual(recorded.calledMethods, [
        'Identity/get',
        'Mailbox/query',
        'Mailbox/query',
        'Email/set',
        'EmailSubmission/set',
      ]);
      assert.equal(recorded.createdEmails.length, 1);
      const email = recorded.createdEmails[0];
      assert.ok(String(email.subject).includes('Test-E-Mail'));
      assert.deepEqual(email.to, [{ email: 'empfaenger@feuerwehr.local' }]);
      assert.equal(recorded.createdSubmissions.length, 1);
      assert.equal(recorded.createdSubmissions[0].identityId, 'id-fw-1');
      assert.equal(recorded.createdSubmissions[0].emailId, '#draft1');

      const logsRes = await adminClient.json<NotificationLogEntry[]>(
        'GET',
        '/api/notifications/logs',
      );
      assert.equal(logsRes.status, 200);
      assert.ok(
        logsRes.data.some(
          (l) => l.recipient === 'empfaenger@feuerwehr.local' && l.status === 'sent' && l.channel === 'jmap',
        ),
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        jmapMockServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  // =========================================================================
  // 7. SQLite-Backup & JSON-Backup/Restore
  // =========================================================================
  await t.test('7. SQLite-Backup & JSON-Backup/Restore', async () => {
    const sqliteRes = await adminClient.request('GET', '/api/admin/backup/sqlite');
    assert.equal(sqliteRes.status, 200);
    assert.equal(
      sqliteRes.buffer.subarray(0, 15).toString('ascii'),
      'SQLite format 3',
    );

    const jsonBackupRes = await adminClient.json<{
      version: number;
      members: Array<{ id: number; card_expires_at?: string | null }>;
      member_licenses: Array<{ license_class: string }>;
      inspections: Array<unknown>;
      vehicles: Array<unknown>;
    }>('GET', '/api/admin/backup/json');
    assert.equal(jsonBackupRes.status, 200);
    assert.ok(jsonBackupRes.data.members.length >= 5);
    const backupPayload = jsonBackupRes.data;

    // Backup/Restore validation (#7): invalid date or unknown license_class -> 400
    const badDateBackup = structuredClone(backupPayload);
    badDateBackup.members[0].card_expires_at = '2026-99-99';
    assert.equal(
      (await adminClient.json('POST', '/api/admin/restore/json', badDateBackup)).status,
      400,
    );

    const badClassBackup = structuredClone(backupPayload);
    if (badClassBackup.member_licenses.length > 0) {
      badClassBackup.member_licenses[0].license_class = 'UNKNOWN_CLASS';
      assert.equal(
        (await adminClient.json('POST', '/api/admin/restore/json', badClassBackup)).status,
        400,
      );
    }

    // Delete a member and verify it is gone
    const delRes = await adminClient.json('DELETE', `/api/members/${memberGreen.id}`);
    assert.equal(delRes.status, 200);
    const checkGone = await adminClient.json('GET', `/api/members/${memberGreen.id}`);
    assert.equal(checkGone.status, 404);

    // Restore from JSON backup
    const restoreRes = await adminClient.json<{
      ok: boolean;
      restored: { members: number };
    }>('POST', '/api/admin/restore/json', backupPayload);
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.data.ok, true);
    assert.equal(restoreRes.data.restored.members, backupPayload.members.length);

    // Verify deleted member and its licenses & inspection are restored
    const checkRestored = await adminClient.json<EvaluatedMember>(
      'GET',
      `/api/members/${memberGreen.id}`,
    );
    assert.equal(checkRestored.status, 200);
    assert.equal(checkRestored.data.first_name, 'Anna');
    assert.equal(checkRestored.data.evaluation.overallStatus, 'green');
    assert.ok(checkRestored.data.licenses.some((l) => l.license_class === 'FW_750'));
  });

  // =========================================================================
  // 8. SQLite-Restore (Binary Upload & Validation)
  // =========================================================================
  await t.test('8. SQLite-Restore (gültiges Backup & ungültige Datei)', async () => {
    const sqliteBackupRes = await adminClient.request('GET', '/api/admin/backup/sqlite');
    assert.equal(sqliteBackupRes.status, 200);
    const sqliteBuffer = sqliteBackupRes.buffer;
    assert.equal(sqliteBuffer.subarray(0, 15).toString('ascii'), 'SQLite format 3');

    // Invalid file must return HTTP 400
    const invalidRes = await adminClient.request(
      'POST',
      '/api/admin/restore/sqlite',
      Buffer.from('not a valid sqlite database file at all - definitely invalid header and too fake'),
      'application/octet-stream',
    );
    assert.equal(invalidRes.status, 400);

    // Delete member and modify vehicle, then restore via SQLite binary backup
    const delMemberRes = await adminClient.json('DELETE', `/api/members/${memberGreen.id}`);
    assert.equal(delMemberRes.status, 200);
    assert.equal((await adminClient.json('GET', `/api/members/${memberGreen.id}`)).status, 404);

    const delVehicleRes = await adminClient.json('DELETE', `/api/vehicles/${testVehicle.id}`);
    assert.equal(delVehicleRes.status, 200);
    assert.equal((await adminClient.json('GET', `/api/vehicles/${testVehicle.id}`)).status, 404);

    const restoreSqliteRes = await adminClient.request(
      'POST',
      '/api/admin/restore/sqlite',
      sqliteBuffer,
      'application/octet-stream',
    );
    assert.equal(restoreSqliteRes.status, 200);
    const restoreBody = JSON.parse(restoreSqliteRes.buffer.toString('utf8')) as {
      ok: boolean;
      restored: { members: number; member_licenses: number; inspections: number; vehicles: number };
    };
    assert.equal(restoreBody.ok, true);
    assert.ok(restoreBody.restored.members >= 5);
    assert.ok(restoreBody.restored.vehicles >= 1);

    // Verify member and vehicle are restored
    const restoredMember = await adminClient.json<EvaluatedMember>(
      'GET',
      `/api/members/${memberGreen.id}`,
    );
    assert.equal(restoredMember.status, 200);
    assert.equal(restoredMember.data.first_name, 'Anna');
    assert.equal(restoredMember.data.evaluation.overallStatus, 'green');

    const restoredVehicle = await adminClient.json<EvaluatedVehicle>(
      'GET',
      `/api/vehicles/${testVehicle.id}`,
    );
    assert.equal(restoredVehicle.status, 200);
    assert.equal(restoredVehicle.data.name, 'TSF-W');
  });

  // =========================================================================
  // 9. Bundesland & Sonderregeln (SH / BY, fw_require_valid_b, strict_inspection_blocking)
  // =========================================================================
  await t.test('9. Bundesland & Sonderregeln', async () => {
    const putRes = await adminClient.json<AppSettingsPublic>('PUT', '/api/settings', {
      federal_state: 'BY',
      state_rules: {
        strict_inspection_blocking: true,
        fw_require_valid_b: true,
      },
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.data.federal_state, 'BY');
    assert.equal(putRes.data.state_rules.strict_inspection_blocking, true);
    assert.equal(putRes.data.state_rules.fw_require_valid_b, true);

    const authStatus = await adminClient.json<{
      needsSetup: boolean;
      federalState: string;
      stateRules: { strict_inspection_blocking: boolean; fw_require_valid_b: boolean };
    }>('GET', '/api/auth/status');
    assert.equal(authStatus.status, 200);
    assert.equal(authStatus.data.federalState, 'BY');
    assert.equal(authStatus.data.stateRules.strict_inspection_blocking, true);
    assert.equal(authStatus.data.stateRules.fw_require_valid_b, true);

    // Kamerad mit FW_750 ohne Klasse B -> red bei fw_require_valid_b: true
    const fwNoBRes = await adminClient.json<EvaluatedMember>('POST', '/api/members', {
      first_name: 'Emil',
      last_name: 'OhneB',
      unit: 'Löschzug 1',
      status: 'active',
      card_expires_at: futureDate,
      licenses: [
        { license_class: 'FW_750', issued_at: pastDate, expires_at: null, key_numbers: [] },
      ],
    });
    assert.equal(fwNoBRes.status, 201);
    await inspectorClient.json('POST', '/api/inspections', {
      member_id: fwNoBRes.data.id,
      inspected_at: today,
      result: 'ok',
    });
    const fwNoBEval = await adminClient.json<EvaluatedMember>(
      'GET',
      `/api/members/${fwNoBRes.data.id}`,
    );
    assert.equal(fwNoBEval.status, 200);
    assert.equal(fwNoBEval.data.evaluation.overallStatus, 'red');

    // Kamerad ohne Kontrolle -> red in Fahrzeugliste bei strict_inspection_blocking: true
    const noInspRes = await adminClient.json<EvaluatedMember>('POST', '/api/members', {
      first_name: 'Franz',
      last_name: 'KeineKontrolle',
      unit: 'Löschzug 1',
      status: 'active',
      card_expires_at: futureDate,
      licenses: [
        { license_class: 'B', issued_at: addMonthsIso(today, -36), expires_at: null, key_numbers: [] },
        { license_class: 'FW_750', issued_at: pastDate, expires_at: null, key_numbers: [] },
      ],
    });
    assert.equal(noInspRes.status, 201);

    const vehicleCheck = await adminClient.json<EvaluatedVehicle>(
      'GET',
      `/api/vehicles/${testVehicle.id}`,
    );
    assert.equal(vehicleCheck.status, 200);
    const driverMap = new Map(vehicleCheck.data.drivers.map((d) => [d.memberId, d]));
    assert.equal(driverMap.get(fwNoBRes.data.id)?.status, 'red');
    assert.equal(driverMap.get(noInspRes.data.id)?.status, 'red');
  });

  // =========================================================================
  // 10. Führerschein-Verlängerung direkt bei der Kontrolle
  // =========================================================================
  await t.test('10. Führerschein-Verlängerung direkt bei der Kontrolle', async () => {
    const expiredDate = addMonthsIso(today, -1);
    const oldCardExpiry = addMonthsIso(today, 2);
    const issuedDate = addMonthsIso(today, -60);
    const renewedClassDate = addMonthsIso(expiredDate, 60);
    const renewedCardDate = addMonthsIso(oldCardExpiry, 180);

    const createRes = await adminClient.json<EvaluatedMember>('POST', '/api/members', {
      first_name: 'Greta',
      last_name: 'Verlaengerung',
      unit: 'Löschzug 1',
      status: 'active',
      card_issued_at: issuedDate,
      card_expires_at: oldCardExpiry,
      licenses: [
        { license_class: 'B', issued_at: issuedDate, expires_at: null, key_numbers: [] },
        { license_class: 'C', issued_at: issuedDate, expires_at: expiredDate, key_numbers: [] },
        { license_class: 'CE', issued_at: issuedDate, expires_at: expiredDate, key_numbers: [] },
      ],
    });
    assert.equal(createRes.status, 201);
    const targetId = createRes.data.id;
    assert.equal(createRes.data.evaluation.overallStatus, 'red');

    // Validierung: unbefristete Klasse darf nicht verlängert werden
    const invalidUnexpiring = await inspectorClient.json<{ error: string }>(
      'POST',
      '/api/inspections',
      {
        member_id: targetId,
        inspected_at: today,
        result: 'ok',
        license_renewals: [{ license_class: 'B', expires_at: renewedClassDate }],
      },
    );
    assert.equal(invalidUnexpiring.status, 400);

    // Validierung: Ablaufdatum vor Erteilungsdatum -> 400, keine Kontrolle & keine Teiländerung
    const invalidBeforeIssued = await inspectorClient.json<{ error: string }>(
      'POST',
      '/api/inspections',
      {
        member_id: targetId,
        inspected_at: today,
        result: 'ok',
        license_renewals: [
          { license_class: 'C', expires_at: renewedClassDate },
          { license_class: 'CE', expires_at: addMonthsIso(issuedDate, -12) },
        ],
      },
    );
    assert.equal(invalidBeforeIssued.status, 400);

    const afterFailed = await adminClient.json<EvaluatedMember>('GET', `/api/members/${targetId}`);
    assert.equal(afterFailed.status, 200);
    assert.equal(afterFailed.data.last_inspection, null);
    assert.equal(
      afterFailed.data.licenses.find((l) => l.license_class === 'C')?.expires_at,
      expiredDate,
    );

    // Erfolgreiche Kontrolle inkl. Verlängerung von C, CE und EU-Karte (4b)
    const renewInspRes = await inspectorClient.json<Inspection>('POST', '/api/inspections', {
      member_id: targetId,
      inspected_at: today,
      result: 'ok',
      notes: 'Neuer Führerschein beim Dienstabend vorgelegt',
      checked_eu_card: true,
      checked_restrictions: true,
      license_renewals: [
        { license_class: 'C', expires_at: renewedClassDate },
        { license_class: 'CE', expires_at: renewedClassDate },
      ],
      card_expires_at: renewedCardDate,
    });
    assert.equal(renewInspRes.status, 201);
    assert.ok(renewInspRes.data.notes?.includes('Neuer Führerschein beim Dienstabend vorgelegt'));
    assert.ok(renewInspRes.data.notes?.includes('Verlängert:'));
    assert.ok(renewInspRes.data.notes?.includes('C ('));
    assert.ok(renewInspRes.data.notes?.includes('CE ('));
    assert.ok(renewInspRes.data.notes?.includes('EU-Karte 4b ('));

    // Mitglied hat aktualisierte Ablaufdaten & grüne Ampel
    const afterRenew = await adminClient.json<EvaluatedMember>('GET', `/api/members/${targetId}`);
    assert.equal(afterRenew.status, 200);
    assert.equal(afterRenew.data.card_expires_at, renewedCardDate);
    assert.equal(
      afterRenew.data.licenses.find((l) => l.license_class === 'C')?.expires_at,
      renewedClassDate,
    );
    assert.equal(
      afterRenew.data.licenses.find((l) => l.license_class === 'CE')?.expires_at,
      renewedClassDate,
    );
    assert.equal(afterRenew.data.evaluation.overallStatus, 'green');

    // Audit-Log enthält renew_licenses und create_inspection mit renewals
    const auditRes = await adminClient.json<AuditLogEntry[]>('GET', '/api/inspections/audit');
    assert.equal(auditRes.status, 200);
    const renewAudit = auditRes.data.find(
      (e) => e.action === 'renew_licenses' && e.entity_type === 'member' && e.entity_id === targetId,
    );
    assert.ok(renewAudit, 'Audit-Log-Eintrag renew_licenses erwartet');
    const details = JSON.parse(renewAudit.details_json ?? '{}') as {
      inspection_id?: number;
      renewals?: Array<{ target: string; old_expires_at: string; new_expires_at: string }>;
    };
    assert.equal(details.inspection_id, renewInspRes.data.id);
    assert.equal(details.renewals?.length, 3);

    // No-Op: identisches Ablaufdatum -> kein Vermerk in notes & kein renew_licenses-Audit-Eintrag
    const noopInspRes = await inspectorClient.json<Inspection>('POST', '/api/inspections', {
      member_id: targetId,
      inspected_at: today,
      result: 'ok',
      notes: 'Nur reguläre Sichtprüfung',
      license_renewals: [{ license_class: 'C', expires_at: renewedClassDate }],
      card_expires_at: renewedCardDate,
    });
    assert.equal(noopInspRes.status, 201);
    assert.equal(noopInspRes.data.notes, 'Nur reguläre Sichtprüfung');

    const auditAfterNoop = await adminClient.json<AuditLogEntry[]>('GET', '/api/inspections/audit');
    assert.equal(auditAfterNoop.status, 200);
    const noopRenewalAudit = auditAfterNoop.data.find((e) => {
      if (e.action !== 'renew_licenses' && e.action !== 'adjust_license_expiry') return false;
      const d = JSON.parse(e.details_json ?? '{}') as { inspection_id?: number };
      return d.inspection_id === noopInspRes.data.id;
    });
    assert.equal(noopRenewalAudit, undefined);

    // Anpassung nach unten (Korrektur) -> "Ablaufdatum angepasst:" statt "Verlängert:" + adjust_license_expiry
    const shortenedDate = addMonthsIso(renewedClassDate, -12);
    const adjustInspRes = await inspectorClient.json<Inspection>('POST', '/api/inspections', {
      member_id: targetId,
      inspected_at: today,
      result: 'ok',
      license_renewals: [{ license_class: 'C', expires_at: shortenedDate }],
    });
    assert.equal(adjustInspRes.status, 201);
    assert.ok(adjustInspRes.data.notes?.includes('Ablaufdatum angepasst:'));
    assert.ok(!adjustInspRes.data.notes?.includes('Verlängert:'));

    const auditAfterAdjust = await adminClient.json<AuditLogEntry[]>('GET', '/api/inspections/audit');
    assert.equal(auditAfterAdjust.status, 200);
    const adjustAudit = auditAfterAdjust.data.find((e) => {
      if (e.action !== 'adjust_license_expiry') return false;
      const d = JSON.parse(e.details_json ?? '{}') as { inspection_id?: number };
      return d.inspection_id === adjustInspRes.data.id;
    });
    assert.ok(adjustAudit, 'Audit-Log-Eintrag adjust_license_expiry erwartet');

    // Zusätzliche Validierungsfälle (alle -> 400)
    const invalidCases: Array<{ label: string; body: Record<string, unknown> }> = [
      {
        label: 'license_renewals kein Array',
        body: { member_id: targetId, inspected_at: today, result: 'ok', license_renewals: 'C' },
      },
      {
        label: 'unbekannte Klasse',
        body: {
          member_id: targetId,
          inspected_at: today,
          result: 'ok',
          license_renewals: [{ license_class: 'XYZ', expires_at: renewedClassDate }],
        },
      },
      {
        label: 'ungültiges Datumsformat',
        body: {
          member_id: targetId,
          inspected_at: today,
          result: 'ok',
          license_renewals: [{ license_class: 'C', expires_at: '2027-99-99' }],
        },
      },
      {
        label: 'nicht besessene Klasse',
        body: {
          member_id: targetId,
          inspected_at: today,
          result: 'ok',
          license_renewals: [{ license_class: 'D', expires_at: renewedClassDate }],
        },
      },
      {
        label: 'doppelte Klasse im Array',
        body: {
          member_id: targetId,
          inspected_at: today,
          result: 'ok',
          license_renewals: [
            { license_class: 'C', expires_at: renewedClassDate },
            { license_class: 'C', expires_at: addMonthsIso(renewedClassDate, 12) },
          ],
        },
      },
      {
        label: 'leeres card_expires_at',
        body: { member_id: targetId, inspected_at: today, result: 'ok', card_expires_at: '' },
      },
      {
        label: 'card_expires_at vor card_issued_at',
        body: {
          member_id: targetId,
          inspected_at: today,
          result: 'ok',
          card_expires_at: addMonthsIso(issuedDate, -1),
        },
      },
    ];

    for (const tc of invalidCases) {
      const res = await inspectorClient.json<{ error: string }>('POST', '/api/inspections', tc.body);
      assert.equal(res.status, 400, `Erwartet HTTP 400 für Fall: ${tc.label}`);
    }

    // card_expires_at bei Mitglied ohne hinterlegtes card_expires_at -> 400
    const noCardRes = await adminClient.json<EvaluatedMember>('POST', '/api/members', {
      first_name: 'Hannes',
      last_name: 'OhneKarte',
      unit: 'Löschzug 1',
      status: 'active',
      card_expires_at: null,
      licenses: [{ license_class: 'B', issued_at: issuedDate, expires_at: null, key_numbers: [] }],
    });
    assert.equal(noCardRes.status, 201);
    const invalidNoCard = await inspectorClient.json<{ error: string }>('POST', '/api/inspections', {
      member_id: noCardRes.data.id,
      inspected_at: today,
      result: 'ok',
      card_expires_at: renewedCardDate,
    });
    assert.equal(invalidNoCard.status, 400);
  });
});
