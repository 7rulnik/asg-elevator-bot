import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { AsgClient, type AccessCode, AsgError, type Transport } from '../src/asg-client.ts';
import { silentLogger } from '../src/log.ts';
import { CodeService } from '../src/service.ts';
import { fakeTransport, loggedInClient, NOW_MS, NOW_S, success, tempSessionPath } from './helpers.ts';

interface Harness {
  service: CodeService;
  transport: ReturnType<typeof fakeTransport>;
  timers: Array<{ callback: () => void; ms: number; cleared: boolean }>;
  codes: AccessCode[];
  logins: string[];
  clock: { now: number };
}

async function harness(
  options: { responses?: Parameters<typeof fakeTransport>; loggedIn?: boolean; cached?: object; syncMinutes?: number } = {},
): Promise<Harness> {
  const path = await tempSessionPath();
  const transport = fakeTransport(...(options.responses ?? []));
  const clock = { now: NOW_MS };
  let client: AsgClient;
  if (options.cached) {
    await writeFile(path, JSON.stringify({ accessToken: 'a', refreshToken: 'r', cachedCode: options.cached }));
    client = new AsgClient({ sessionPath: path, transport, now: () => clock.now });
  } else if (options.loggedIn === false) {
    client = new AsgClient({ sessionPath: path, transport, now: () => clock.now });
  } else {
    client = await loggedInClient(path, transport as Transport, () => clock.now);
  }
  const timers: Harness['timers'] = [];
  const service = new CodeService({
    client,
    logger: silentLogger,
    phone: '555000111',
    syncIntervalMs: (options.syncMinutes ?? 360) * 60_000,
    now: () => clock.now,
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as Harness['timers'][number]).cleared = true;
    },
  });
  const codes: AccessCode[] = [];
  const logins: string[] = [];
  service.onCodeChange((code) => void codes.push(code));
  service.onLoginRequired((reason) => void logins.push(reason));
  return { service, transport, timers, codes, logins, clock };
}

const activeTimers = (h: Harness) => h.timers.filter((t) => !t.cleared);
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Timer callbacks start async work (file I/O); wait for its visible effect. */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(condition(), 'condition not reached in time');
}

describe('CodeService', () => {
  test('a restart with a valid cached code neither fetches nor re-announces it', async () => {
    const h = await harness({ cached: { code: '111111', expiresAt: NOW_S + 3600, source: null, stale: false } });
    await h.service.start();
    await flush();
    assert.equal(h.transport.calls.length, 0);
    assert.deepEqual(h.codes, []);
    // Next sync: at expiry + 5 s, as that is sooner than the 6 h periodic check.
    assert.deepEqual(activeTimers(h).map((t) => t.ms), [3600_000 + 5_000]);
    assert.equal(h.service.status().session, 'active');
  });

  test('a new code from ASG is announced once and the next sync is scheduled', async () => {
    const h = await harness({ responses: [success()] });
    await h.service.start();
    await flush();
    assert.deepEqual(h.codes.map((c) => c.code), ['123456']);
    assert.deepEqual(activeTimers(h).map((t) => t.ms), [360 * 60_000]);
    await h.service.getCode();
    await flush();
    assert.equal(h.codes.length, 1);
    assert.equal(activeTimers(h).length, 1, 'cached reads keep the scheduled sync');
  });

  test('the scheduled sync asks ASG and announces a changed code', async () => {
    const h = await harness({ responses: [success(), success({ code: '222222' })] });
    await h.service.start();
    const timer = activeTimers(h)[0]!;
    h.clock.now += timer.ms;
    timer.cleared = true; // fired timers are no longer pending
    timer.callback();
    await waitFor(() => h.codes.length === 2);
    assert.deepEqual(h.codes.map((c) => c.code), ['123456', '222222']);
    assert.equal(h.transport.calls.length, 2);
  });

  test('forced refreshes are limited to one per 30 seconds', async () => {
    const h = await harness({ responses: [success(), success()] });
    await h.service.start();
    await h.service.getCode({ fresh: true });
    assert.equal(h.transport.calls.length, 1);
    h.clock.now += 30_000;
    await h.service.getCode({ fresh: true });
    assert.equal(h.transport.calls.length, 2);
  });

  test('failures back off and a lost session asks for a login once', async () => {
    const h = await harness({
      responses: [
        new AsgError('NETWORK_ERROR'),
        new AsgError('PHONE_DETACHED', 401),
        new AsgError('PHONE_DETACHED', 401),
      ],
    });
    await h.service.start();
    assert.deepEqual(activeTimers(h).map((t) => t.ms), [30_000]);
    assert.equal(h.service.status().lastError?.code, 'NETWORK_ERROR');

    const retry = activeTimers(h)[0]!;
    h.clock.now += retry.ms;
    retry.cleared = true;
    retry.callback();
    await waitFor(() => h.logins.length === 1);
    assert.deepEqual(h.logins, ['PHONE_DETACHED']);
    assert.equal(activeTimers(h).length, 0);
    assert.equal(h.service.status().session, 'login_required');

    await assert.rejects(h.service.getCode(), { code: 'PHONE_DETACHED' });
    await flush();
    assert.equal(h.logins.length, 1, 'no repeated login alerts');
  });

  test('without a session the service waits for a login', async () => {
    const h = await harness({ loggedIn: false });
    await h.service.start();
    await flush();
    assert.deepEqual(h.logins, ['LOGIN_REQUIRED']);
    assert.equal(h.transport.calls.length, 0);
  });

  test('an SMS login brings the session back and fetches the code', async () => {
    const h = await harness({
      loggedIn: false,
      responses: [{ status: 0, activeSession: true }, { status: 0, accessToken: 'a', refreshToken: 'r' }, success()],
    });
    await h.service.start();
    assert.deepEqual(await h.service.requestOtp(), { activeSession: true });
    await assert.rejects(h.service.requestOtp(), { code: 'OTP_RATE_LIMITED', retryAfterSeconds: 60 });
    const code = await h.service.verifyOtp('1234', { takeover: true });
    assert.equal(code.code, '123456');
    assert.deepEqual(h.transport.calls[1], ['/api/auth/verify-otp', { phone: '555000111', otp: '1234', confirmTakeover: true }, null]);
    assert.equal(h.service.status().session, 'active');
  });
});
