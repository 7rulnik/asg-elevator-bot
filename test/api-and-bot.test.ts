import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AsgError } from '../src/asg-client.ts';
import { createApiServer } from '../src/http-api.ts';
import { silentLogger } from '../src/log.ts';
import { CodeService } from '../src/service.ts';
import { TelegramBot } from '../src/telegram.ts';
import { UserStore } from '../src/user-store.ts';
import { fakeTransport, loggedInClient, NOW_MS, success, tempSessionPath } from './helpers.ts';

const TOKEN = 'test-token-0123456789abcdef';

async function makeService(responses: Parameters<typeof fakeTransport>) {
  const transport = fakeTransport(...responses);
  const client = await loggedInClient(await tempSessionPath(), transport, () => NOW_MS);
  const service = new CodeService({
    client,
    logger: silentLogger,
    phone: '555000111',
    syncIntervalMs: 0,
    now: () => NOW_MS,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return { service, transport };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('HTTP API', () => {
  test('health is open, everything else needs the bearer token', async () => {
    const { service } = await makeService([success()]);
    const base = await listen(createApiServer({ service, logger: silentLogger, apiToken: TOKEN }));

    assert.equal((await fetch(`${base}/health`)).status, 200);
    const anonymous = await fetch(`${base}/api/code`);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers.get('www-authenticate'), 'Bearer');
    assert.equal((await fetch(`${base}/api/code`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);

    const response = await fetch(`${base}/api/code`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.code, '123456');
    assert.equal(body.remainingSeconds, 86400);
  });

  test('without a configured token the API is off', async () => {
    const { service } = await makeService([]);
    const base = await listen(createApiServer({ service, logger: silentLogger, apiToken: undefined }));
    const response = await fetch(`${base}/api/code`, { headers: { Authorization: 'Bearer anything' } });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'API_TOKEN_NOT_CONFIGURED' });
  });

  test('routes, methods, validation and ASG errors map to status codes', async () => {
    const { service, transport } = await makeService([
      new AsgError('PHONE_DETACHED', 401),
      { status: 0, activeSession: false },
    ]);
    const base = await listen(createApiServer({ service, logger: silentLogger, apiToken: TOKEN }));
    const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

    assert.equal((await fetch(`${base}/api/nope`, { headers: auth })).status, 404);
    assert.equal((await fetch(`${base}/api/code`, { method: 'DELETE', headers: auth })).status, 405);

    const lost = await fetch(`${base}/api/code`, { headers: auth });
    assert.equal(lost.status, 503);
    assert.deepEqual(await lost.json(), { error: 'PHONE_DETACHED' });
    const status = await (await fetch(`${base}/api/status`, { headers: auth })).json() as Record<string, unknown>;
    assert.equal(status.session, 'login_required');

    const bad = await fetch(`${base}/api/login/verify-otp`, { method: 'POST', headers: auth, body: '{"otp":"x"}' });
    assert.deepEqual([bad.status, await bad.json()], [400, { error: 'INVALID_OTP' }]);
    const broken = await fetch(`${base}/api/login/verify-otp`, { method: 'POST', headers: auth, body: '{' });
    assert.equal(broken.status, 400);

    const sms = await fetch(`${base}/api/login/request-otp`, { method: 'POST', headers: auth });
    assert.deepEqual([sms.status, await sms.json()], [200, { activeSession: false }]);
    const again = await fetch(`${base}/api/login/request-otp`, { method: 'POST', headers: auth });
    assert.equal(again.status, 429);
    assert.equal(again.headers.get('retry-after'), '60');
    assert.equal(transport.calls.length, 2);
  });
});

describe('Telegram bot', () => {
  async function fakeTelegram() {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const results: Record<string, unknown> = { getUpdates: [], getMe: { id: 42, is_bot: true, username: 'asg_test_bot' } };
    const server = createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const method = request.url!.split('/').pop()!;
      calls.push({ method, params: JSON.parse(raw) });
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ ok: true, result: results[method] ?? true }));
    });
    const apiBase = await listen(server);
    return {
      apiBase,
      calls,
      sent: () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.params),
      lastTo: (chatId: number | string) =>
        calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === chatId).at(-1)?.params.text as string,
    };
  }

  /** A user store that already contains `userIds`. */
  async function makeStore(userIds: number[] = [], now = () => NOW_MS) {
    const store = await UserStore.open(join(dirname(await tempSessionPath()), 'telegram-users.json'), now);
    for (const id of userIds) {
      const { token } = await store.createInvite();
      await store.redeem(token, { id, name: `User ${id}`, username: null });
    }
    return store;
  }

  const message = (fromId: number, text: string, chatType = 'private', from: Record<string, unknown> = {}) => ({
    update_id: 1,
    message: {
      message_id: 7, date: NOW_MS / 1000, text, chat: { id: fromId, type: chatType }, from: { id: fromId, ...from },
    },
  });

  test('users get the code, strangers are told to ask for an invite, groups stay quiet', async () => {
    const telegram = await fakeTelegram();
    const { service } = await makeService([success()]);
    const bot = new TelegramBot({
      token: 'TOKEN', service, logger: silentLogger, apiBase: telegram.apiBase, now: () => NOW_MS,
      adminUserId: 2, users: await makeStore([1]), notifyChatIds: ['-100500'], timeZone: 'Asia/Tbilisi',
    });

    await bot.handleUpdate(message(1, '/code'));
    await bot.handleUpdate(message(99, '/code'));
    await bot.handleUpdate(message(98, '/code', 'group'));
    await bot.handleUpdate(message(1, '/invite'));
    await new Promise((resolve) => setTimeout(resolve, 50));

    const toUser = telegram.sent().filter((m) => m.chat_id === 1).map((m) => m.text as string);
    assert.match(toUser[0]!, /^Elevator code: <code>123456<\/code>\nValid until 16 Jan, 12:00 \(24 h 0 min left\)$/);
    assert.equal(toUser[1], 'Only the admin can do that.');
    assert.equal(telegram.lastTo(99), 'This bot is private. Ask its owner for an invite link.\nYour Telegram user id: <code>99</code>');
    assert.equal(telegram.lastTo(98), undefined);
    // The first fetch is a new code, so it was also pushed to the notify chat.
    assert.match(telegram.lastTo('-100500'), /^New elevator code: <code>123456<\/code>/);
  });

  test('the admin adds a user with a one-time invite link and can remove them', async () => {
    const telegram = await fakeTelegram();
    const { service } = await makeService([success()]);
    const users = await makeStore();
    const bot = new TelegramBot({
      token: 'TOKEN', service, logger: silentLogger, apiBase: telegram.apiBase, now: () => NOW_MS,
      adminUserId: 2, users, notifyChatIds: [], timeZone: 'UTC',
    });

    await bot.handleUpdate(message(2, '/invite'));
    const link = /https:\/\/t\.me\/asg_test_bot\?start=([A-Za-z0-9_-]+)/.exec(telegram.lastTo(2));
    assert.ok(link, telegram.lastTo(2));
    assert.match(telegram.lastTo(2), /valid until 16 Jan, 08:00/);

    await bot.handleUpdate(message(5, `/start ${link[1]}`, 'private', { first_name: 'Ann', last_name: 'Lee', username: 'ann_l' }));
    assert.match(telegram.lastTo(5), /^Welcome! You can use this bot now\./);
    assert.equal(telegram.lastTo(2), 'Ann Lee @ann_l (<code>5</code>) joined with an invite link.');
    await bot.handleUpdate(message(5, '/code'));
    assert.match(telegram.lastTo(5), /^Elevator code: <code>123456<\/code>/);

    // One person per link.
    await bot.handleUpdate(message(6, `/start ${link[1]}`));
    assert.equal(telegram.lastTo(6), 'This invite link is invalid, already used or expired. Ask for a new one.');
    // The list survives a restart.
    assert.equal((await UserStore.open(users.path)).has(5), true);

    await bot.handleUpdate(message(2, '/users'));
    assert.match(telegram.lastTo(2), /^Users:\n• Ann Lee @ann_l \(<code>5<\/code>\), added 15 Jan, 08:00/);

    await bot.handleUpdate(message(2, '/invite'));
    await bot.handleUpdate(message(2, '/revoke invites'));
    assert.equal(telegram.lastTo(2), 'Cancelled unused invite links: 1.');
    await bot.handleUpdate(message(2, '/revoke 5'));
    assert.equal(telegram.lastTo(2), 'Removed Ann Lee @ann_l (<code>5</code>). They can no longer use this bot.');
    await bot.handleUpdate(message(5, '/code'));
    assert.match(telegram.lastTo(5), /^This bot is private\./);
    await bot.handleUpdate(message(2, '/revoke 5'));
    assert.equal(telegram.lastTo(2), 'No user with id 5. /users lists them.');
  });

  test('invite links expire after 24 hours', async () => {
    let now = NOW_MS;
    const store = await makeStore([], () => now);
    const { token } = await store.createInvite();
    assert.equal(store.pendingInvites(), 1);
    now += 24 * 3600_000;
    assert.equal(store.pendingInvites(), 0);
    assert.equal(await store.redeem(token, { id: 5, name: 'Ann', username: null }), 'invalid');
    assert.equal(store.has(5), false);
  });

  test('the admin logs in from the chat and the OTP message is deleted', async () => {
    const telegram = await fakeTelegram();
    const { service, transport } = await makeService([
      { status: 0, activeSession: true },
      { status: 0, accessToken: 'n', refreshToken: 'm' },
      success(),
    ]);
    const bot = new TelegramBot({
      token: 'TOKEN', service, logger: silentLogger, apiBase: telegram.apiBase, now: () => NOW_MS,
      adminUserId: 2, users: await makeStore([1]), notifyChatIds: [], timeZone: 'UTC',
    });

    await bot.handleUpdate(message(1, '/login'));
    assert.equal(telegram.lastTo(1), 'Only the admin can do that.');
    await bot.handleUpdate(message(2, '/login'));
    assert.match(telegram.lastTo(2), /takeover/);
    await bot.handleUpdate(message(2, '/otp 4321 takeover'));
    assert.deepEqual(telegram.calls.find((c) => c.method === 'deleteMessage')!.params, { chat_id: 2, message_id: 7 });
    assert.deepEqual(transport.calls[1]![1], { phone: '555000111', otp: '4321', confirmTakeover: true });
    assert.match(telegram.lastTo(2), /^Logged in to ASG\.\n\nElevator code: <code>123456<\/code>/);
  });

  test('old queued commands are ignored', async () => {
    const telegram = await fakeTelegram();
    const { service, transport } = await makeService([]);
    const bot = new TelegramBot({
      token: 'TOKEN', service, logger: silentLogger, apiBase: telegram.apiBase, now: () => NOW_MS + 600_000,
      adminUserId: 2, users: await makeStore([1]), notifyChatIds: [], timeZone: 'UTC',
    });
    await bot.handleUpdate(message(1, '/code'));
    assert.equal(telegram.calls.length, 0);
    assert.equal(transport.calls.length, 0);
  });
});
