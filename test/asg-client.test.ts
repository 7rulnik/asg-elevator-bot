import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { AsgClient, AsgError } from '../src/asg-client.ts';
import { fakeTransport, loggedInClient, NOW_MS, NOW_S, success, tempSessionPath } from './helpers.ts';

const saved = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
const asgError = (code: string, status?: number) => new AsgError(code, status);

describe('AsgClient', () => {
  test('fetch is an empty POST and the cache survives a new client', async () => {
    const path = await tempSessionPath();
    const transport = fakeTransport(success({ source: 'engine' }));
    const client = await loggedInClient(path, transport);
    const first = await client.getCode();
    assert.equal(first.cached, false);
    assert.equal(first.remainingSeconds, 86400);
    assert.equal(first.source, 'engine');
    assert.deepEqual(transport.calls, [['/api/codes/access-code', null, 'old-access']]);

    const other = new AsgClient({ sessionPath: path, transport, now: () => NOW_MS + 60_000 });
    const second = await other.getCode();
    assert.equal(second.cached, true);
    assert.equal(second.remainingSeconds, 86340);
    assert.equal(transport.calls.length, 1);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  });

  test('reads an existing session file', async () => {
    const path = await tempSessionPath();
    await writeFile(path, JSON.stringify({
      accessToken: 'a', refreshToken: 'r',
      cachedCode: { code: '654321', expiresAt: NOW_S + 100, source: null, stale: false },
    }));
    const client = new AsgClient({ sessionPath: path, transport: fakeTransport(), now: () => NOW_MS });
    const code = await client.getCode();
    assert.equal(code.code, '654321');
    assert.equal(code.cached, true);
    assert.equal(code.expiresAt, new Date((NOW_S + 100) * 1000).toISOString());
  });

  test('an expired cache causes a new request', async () => {
    const path = await tempSessionPath();
    let now = NOW_MS;
    const transport = fakeTransport(success({ expiry: { timestamp: NOW_S + 1 } }), success({ code: '654321' }));
    const client = await loggedInClient(path, transport, () => now);
    await client.getCode();
    now = NOW_MS + 2000;
    assert.equal((await client.getCode()).code, '654321');
    assert.equal(transport.calls.length, 2);
  });

  test('401 refreshes both tokens and retries once', async () => {
    const path = await tempSessionPath();
    const transport = fakeTransport(
      asgError('HTTP_401', 401),
      { status: 0, accessToken: 'new-access', refreshToken: 'new-refresh' },
      success(),
    );
    const client = await loggedInClient(path, transport);
    await client.getCode();
    assert.deepEqual(transport.calls, [
      ['/api/codes/access-code', null, 'old-access'],
      ['/api/auth/refresh-token', { refreshToken: 'old-refresh' }, null],
      ['/api/codes/access-code', null, 'new-access'],
    ]);
    const state = await saved(path);
    assert.equal(state.accessToken, 'new-access');
    assert.equal(state.refreshToken, 'new-refresh');
  });

  test('a second 401 does not loop and reports SESSION_EXPIRED', async () => {
    const path = await tempSessionPath();
    const transport = fakeTransport(
      asgError('HTTP_401', 401),
      { accessToken: 'new-access', refreshToken: 'new-refresh' },
      asgError('HTTP_401', 401),
    );
    const client = await loggedInClient(path, transport);
    await assert.rejects(client.getCode(), { code: 'SESSION_EXPIRED' });
    assert.equal(transport.calls.length, 3);
  });

  test('a rejected refresh token reports SESSION_EXPIRED with the upstream code', async () => {
    const path = await tempSessionPath();
    const transport = fakeTransport(asgError('HTTP_401', 401), asgError('INVALID_REFRESH_TOKEN', 401));
    const client = await loggedInClient(path, transport);
    await assert.rejects(client.getCode(), { code: 'SESSION_EXPIRED', upstreamCode: 'INVALID_REFRESH_TOKEN' });
    assert.equal((await saved(path)).refreshToken, 'old-refresh');
  });

  test('PHONE_DETACHED does not attempt a token refresh', async () => {
    const path = await tempSessionPath();
    const transport = fakeTransport(asgError('PHONE_DETACHED', 401));
    const client = await loggedInClient(path, transport);
    await assert.rejects(client.getCode(), { code: 'PHONE_DETACHED' });
    assert.equal(transport.calls.length, 1);
  });

  test('an incomplete token refresh preserves the saved session', async () => {
    const path = await tempSessionPath();
    const transport = fakeTransport(asgError('HTTP_401', 401), { accessToken: 'partial' });
    const client = await loggedInClient(path, transport);
    await assert.rejects(client.getCode(), { code: 'INCOMPLETE_LOGIN_RESPONSE' });
    assert.equal((await saved(path)).accessToken, 'old-access');
    assert.equal(transport.calls.length, 2);
  });

  test('expired, malformed and millisecond expiries are rejected and not cached', async () => {
    const cases: Array<[unknown, string]> = [
      [NOW_S - 1, 'CODE_EXPIRED'],
      [NOW_S, 'CODE_EXPIRED'],
      [null, 'INVALID_EXPIRY_TIMESTAMP'],
      [(NOW_S + 86400) * 1000, 'INVALID_EXPIRY_TIMESTAMP'],
      [true, 'INVALID_EXPIRY_TIMESTAMP'],
      [NOW_S + 0.5 + 86400, 'INVALID_EXPIRY_TIMESTAMP'],
    ];
    for (const [timestamp, code] of cases) {
      const path = await tempSessionPath();
      const client = await loggedInClient(path, fakeTransport(success({ expiry: { timestamp } })));
      await assert.rejects(client.getCode(), { code }, `expiry ${String(timestamp)}`);
      assert.equal((await saved(path)).cachedCode, undefined);
    }
  });

  test('a non-numeric code is rejected', async () => {
    const path = await tempSessionPath();
    const client = await loggedInClient(path, fakeTransport(success({ code: '12a456' })));
    await assert.rejects(client.getCode(), { code: 'INVALID_ACCESS_CODE' });
  });

  test('an ASG CODE_EXPIRED verdict drops the cached code', async () => {
    const path = await tempSessionPath();
    const client = await loggedInClient(path, fakeTransport(success(), { status: -3, errorCode: 'CODE_EXPIRED' }));
    await client.getCode();
    await assert.rejects(client.getCode({ fresh: true }), { code: 'CODE_EXPIRED' });
    assert.equal((await saved(path)).cachedCode, undefined);
  });

  test('network errors and lost sessions keep a still valid cached code', async () => {
    for (const failure of [asgError('NETWORK_ERROR'), asgError('HTTP_503', 503)]) {
      const path = await tempSessionPath();
      const client = await loggedInClient(path, fakeTransport(success(), failure));
      await client.getCode();
      await assert.rejects(client.getCode({ fresh: true }), { code: failure.code });
      assert.equal((await client.getCode()).code, '123456');
    }
    const path = await tempSessionPath();
    const client = await loggedInClient(path, fakeTransport(
      success(), asgError('HTTP_401', 401), asgError('HTTP_401', 401),
    ));
    await client.getCode();
    await assert.rejects(client.getCode({ fresh: true }), { code: 'SESSION_EXPIRED' });
    assert.equal((await client.getCode()).cached, true);
  });

  test('an error status with a code is not accepted', async () => {
    const path = await tempSessionPath();
    const client = await loggedInClient(path, fakeTransport(success({ status: -4, reason: 'CODES_MOVED' })));
    await assert.rejects(client.getCode(), { code: 'CODES_MOVED' });
  });

  test('session takeover is explicit', async () => {
    const path = await tempSessionPath();
    const response = { status: 0, accessToken: 'new-access', refreshToken: 'new-refresh' };
    const transport = fakeTransport(response, response);
    const client = await loggedInClient(path, transport);
    await client.verifyOtp('TEST_PHONE', 'TEST_OTP');
    assert.deepEqual(transport.calls[0], ['/api/auth/verify-otp', { phone: 'TEST_PHONE', otp: 'TEST_OTP' }, null]);
    await client.verifyOtp('TEST_PHONE', 'TEST_OTP', { confirmTakeover: true });
    assert.equal(transport.calls[1]![1]!.confirmTakeover, true);
  });

  test('login replaces the whole session, including the cached code', async () => {
    const path = await tempSessionPath();
    const client = await loggedInClient(path, fakeTransport(success(), { status: 0, accessToken: 'x', refreshToken: 'y' }));
    await client.getCode();
    await client.verifyOtp('TEST_PHONE', 'TEST_OTP');
    assert.deepEqual(await saved(path), { accessToken: 'x', refreshToken: 'y' });
  });

  test('the OTP request uses the register route and reports an active session', async () => {
    const path = await tempSessionPath();
    const transport = fakeTransport({ status: 0, activeSession: true });
    const client = await loggedInClient(path, transport);
    assert.deepEqual(await client.requestOtp('TEST_PHONE'), { activeSession: true });
    assert.deepEqual(transport.calls, [['/api/auth/register', { phone: 'TEST_PHONE' }, null]]);
  });

  test('without a session the code endpoint is never called', async () => {
    const path = await tempSessionPath();
    const transport = fakeTransport();
    const client = new AsgClient({ sessionPath: path, transport });
    assert.equal(await client.hasSession(), false);
    await assert.rejects(client.getCode(), { code: 'LOGIN_REQUIRED' });
    assert.deepEqual(transport.calls, []);
  });

  test('concurrent callers share one fetch', async () => {
    const path = await tempSessionPath();
    const transport = fakeTransport(success());
    const client = await loggedInClient(path, transport);
    const results = await Promise.all([client.getCode(), client.getCode(), client.getCode()]);
    assert.deepEqual(results.map((r) => r.cached), [false, true, true]);
    assert.equal(transport.calls.length, 1);
  });
});
