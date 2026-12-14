// Telegram bot over the plain Bot API (long polling, no library).
// Users ask for the code. They join through one-time invite links from the
// admin (one Telegram user, set in env), who can also log in to ASG from the
// chat. New codes go to notify chats (a private channel, a group or a user): the
// bot edits its pinned code message while it is the last one there, else posts
// and pins a new one and deletes the old one.

import { type AccessCode, AsgError } from './asg-client.ts';
import type { CodeMessages } from './code-messages.ts';
import { Mutex } from './json-file.ts';
import type { Logger } from './log.ts';
import { type CodeService, ServiceError } from './service.ts';
import type { UserStore } from './user-store.ts';

const POLL_TIMEOUT_SECONDS = 50;
/** Commands that waited while the service was down are not run after this long. */
const MAX_UPDATE_AGE_SECONDS = 300;

export interface TelegramOptions {
  token: string;
  service: CodeService;
  logger: Logger;
  /** The one user who manages the bot; null until configured. */
  adminUserId: number | null;
  users: UserStore;
  notifyChatIds: readonly string[];
  /** Which message to edit in each notify chat. */
  codeMessages: CodeMessages;
  timeZone: string;
  apiBase?: string;
  now?: () => number;
}

interface TelegramMessage {
  message_id: number;
  date: number;
  text?: string;
  chat: { id: number; type: string; username?: string };
  /** Set on the "… pinned a message" notice. */
  pinned_message?: unknown;
  from?: TelegramSender;
}

interface TelegramSender {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  channel_post?: TelegramMessage;
}

export class TelegramApiError extends Error {
  readonly errorCode: number | undefined;

  constructor(message: string, errorCode?: number) {
    super(message);
    this.name = 'TelegramApiError';
    this.errorCode = errorCode;
  }
}

const USER_COMMANDS = [
  { command: 'code', description: 'Current elevator code' },
  { command: 'refresh', description: 'Ask ASG again' },
  { command: 'status', description: 'Service and ASG session status' },
  { command: 'help', description: 'What this bot can do' },
];

const ADMIN_COMMANDS = [
  ...USER_COMMANDS.slice(0, 3),
  { command: 'invite', description: 'One-time invite link for a new user' },
  { command: 'users', description: 'Who can use the bot' },
  { command: 'revoke', description: '/revoke ID, or /revoke invites' },
  { command: 'login', description: 'Send the ASG login SMS' },
  { command: 'otp', description: '/otp 123456 [takeover]' },
  ...USER_COMMANDS.slice(3),
];

export class TelegramBot {
  readonly #options: TelegramOptions;
  readonly #apiBase: string;
  readonly #now: () => number;
  #abort = new AbortController();
  #offset = 0;
  #running: Promise<void> | null = null;
  #username: string | null = null;
  /** Two quick code changes must not both post a new message to a chat. */
  #publishing = new Mutex();

  constructor(options: TelegramOptions) {
    this.#options = options;
    this.#apiBase = options.apiBase ?? 'https://api.telegram.org';
    this.#now = options.now ?? Date.now;
    options.service.onCodeChange((code) => this.#publish(code));
    options.service.onLoginRequired((reason) => this.#notifyAdmin(loginRequiredText(reason)));
  }

  start(): void {
    this.#abort = new AbortController();
    this.#running = this.#run();
  }

  async stop(): Promise<void> {
    this.#abort.abort();
    await this.#running;
  }

  async #run(): Promise<void> {
    const { logger, adminUserId } = this.#options;
    try {
      // Everyone sees the user commands; the admin's chat also gets the admin ones.
      await this.call('setMyCommands', { commands: USER_COMMANDS });
      if (adminUserId !== null) {
        await this.call('setMyCommands', { commands: ADMIN_COMMANDS, scope: { type: 'chat', chat_id: adminUserId } });
      }
    } catch (error) {
      logger.warn('telegram setMyCommands failed', { error: describe(error) });
    }
    let failures = 0;
    while (!this.#abort.signal.aborted) {
      try {
        const updates = await this.call<TelegramUpdate[]>('getUpdates', {
          offset: this.#offset,
          timeout: POLL_TIMEOUT_SECONDS,
          // Channel posts only tell the bot that its code message is no longer the last one.
          allowed_updates: ['message', 'channel_post'],
        });
        failures = 0;
        for (const update of updates) {
          this.#offset = update.update_id + 1;
          await this.handleUpdate(update).catch((error: unknown) =>
            logger.error('telegram update failed', { error: describe(error) }));
        }
      } catch (error) {
        if (this.#abort.signal.aborted) break;
        failures += 1;
        const delay = Math.min(5_000 * 2 ** (failures - 1), 60_000);
        logger.warn('telegram polling failed', { error: describe(error), retryInSeconds: delay / 1000 });
        await sleep(delay, this.#abort.signal);
      }
    }
  }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    const post = update.message ?? update.channel_post;
    // A pin notice under the code message does not make it any less the last one.
    if (post && !post.pinned_message) this.#seen(post.chat, post.message_id);
    const message = update.message;
    if (!message?.text || !message.from) return;
    const match = /^\/([a-z_]+)(?:@\S+)?(?:\s+(.*))?$/is.exec(message.text.trim());
    if (!match) return;
    if (this.#now() / 1000 - message.date > MAX_UPDATE_AGE_SECONDS) return;
    const command = match[1]!.toLowerCase();
    const args = (match[2] ?? '').trim().split(/\s+/).filter(Boolean);
    const from = message.from;
    const isAdmin = from.id === this.#options.adminUserId;
    const isAllowed = isAdmin || this.#options.users.has(from.id);
    const reply = (text: string) => this.send(message.chat.id, text);

    if (!isAllowed) {
      // Only answer in private chats, so a group never hears from the bot.
      if (message.chat.type !== 'private') return;
      if (command === 'start' && args[0]) {
        await this.#redeem(from, args[0], reply);
        return;
      }
      await reply(`This bot is private. Ask its owner for an invite link.\nYour Telegram user id: <code>${from.id}</code>`);
      return;
    }

    const { service, timeZone } = this.#options;
    try {
      switch (command) {
        case 'start':
        case 'help':
          await reply(helpText(isAdmin));
          return;
        case 'code':
          await reply(formatCode(await service.getCode(), timeZone, 'Elevator code'));
          return;
        case 'refresh':
          await reply(formatCode(await service.getCode({ fresh: true }), timeZone, 'Elevator code'));
          return;
        case 'status':
          await reply(formatStatus(service, timeZone));
          return;
        case 'invite':
          if (!isAdmin) break;
          await this.#invite(reply);
          return;
        case 'users':
          if (!isAdmin) break;
          await reply(this.#usersText());
          return;
        case 'revoke':
          if (!isAdmin) break;
          await this.#revoke(args, reply);
          return;
        case 'login':
          if (!isAdmin) break;
          await this.#login(reply);
          return;
        case 'otp':
          if (!isAdmin) break;
          await this.#verify(message, args, reply);
          return;
        default:
          await reply('Unknown command. /help lists them.');
          return;
      }
      await reply('Only the admin can do that.');
    } catch (error) {
      await reply(errorText(error));
    }
  }

  async #redeem(from: TelegramSender, token: string, reply: (text: string) => Promise<unknown>): Promise<void> {
    const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || String(from.id);
    const result = await this.#options.users.redeem(token, { id: from.id, name, username: from.username ?? null });
    if (result !== 'added') {
      await reply('This invite link is invalid, already used or expired. Ask for a new one.');
      return;
    }
    this.#options.logger.info('telegram user joined with an invite', { userId: from.id });
    await reply(`Welcome! You can use this bot now.\n\n${helpText(false)}`);
    await this.#notifyAdmin(`${describeUser({ id: from.id, name, username: from.username ?? null })} joined with an invite link.`);
  }

  async #invite(reply: (text: string) => Promise<unknown>): Promise<void> {
    this.#username ??= (await this.call<{ username: string }>('getMe', {})).username;
    const { token, expiresAt } = await this.#options.users.createInvite();
    await reply(`Invite link for one person, valid until ${formatTime(Date.parse(expiresAt), this.#options.timeZone)}:\n\n`
      + `https://t.me/${this.#username}?start=${token}\n\n`
      + 'Forward it to the person you want to add. /revoke invites cancels unused links.');
  }

  #usersText(): string {
    const { users, timeZone } = this.#options;
    const list = users.list();
    const lines = list.length === 0
      ? ['No users yet. /invite makes an invite link.']
      : ['Users:', ...list.map((user) =>
        `• ${describeUser(user)}, added ${formatTime(Date.parse(user.addedAt), timeZone)}`)];
    const pending = users.pendingInvites();
    if (pending > 0) lines.push('', `Unused invite links: ${pending}. /revoke invites cancels them.`);
    if (list.length > 0) lines.push('', 'To remove someone: <code>/revoke ID</code>');
    return lines.join('\n');
  }

  async #revoke(args: string[], reply: (text: string) => Promise<unknown>): Promise<void> {
    const [target] = args;
    const { users } = this.#options;
    if (target?.toLowerCase() === 'invites') {
      const count = await users.revokeInvites();
      await reply(count > 0 ? `Cancelled unused invite links: ${count}.` : 'There are no unused invite links.');
      return;
    }
    if (!target || !/^[0-9]{1,16}$/.test(target)) {
      await reply('Usage: <code>/revoke ID</code> (ids are in /users) or <code>/revoke invites</code>');
      return;
    }
    const removed = await users.remove(Number(target));
    await reply(removed
      ? `Removed ${describeUser(removed)}. They can no longer use this bot.`
      : `No user with id ${target}. /users lists them.`);
  }

  async #login(reply: (text: string) => Promise<unknown>): Promise<void> {
    const { service } = this.#options;
    if (!service.phoneConfigured) {
      await reply('ASG_PHONE is not set, so the service does not know which number to log in with.');
      return;
    }
    const { activeSession } = await service.requestOtp();
    await reply(activeSession
      ? 'ASG sent the login SMS. Another device is logged in to this account. '
        + 'Send <code>/otp CODE takeover</code> to replace that session; the ASG app on it will be logged out.'
      : 'ASG sent the login SMS. Send <code>/otp CODE</code>.');
  }

  async #verify(message: TelegramMessage, args: string[], reply: (text: string) => Promise<unknown>): Promise<void> {
    const [otp, flag] = args;
    if (!otp || !/^[0-9]{4,8}$/.test(otp) || (flag !== undefined && flag.toLowerCase() !== 'takeover')) {
      await reply('Usage: <code>/otp 123456</code> or <code>/otp 123456 takeover</code>');
      return;
    }
    // The OTP is single-use, but keep it out of the chat history anyway.
    await this.call('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id })
      .catch(() => {});
    const code = await this.#options.service.verifyOtp(otp, { takeover: flag !== undefined });
    await reply(`Logged in to ASG.\n\n${formatCode(code, this.#options.timeZone, 'Elevator code')}`);
  }

  async #publish(code: AccessCode): Promise<void> {
    // The message may be read long after it was written, so no "N h left" in it.
    const text = formatCode(code, this.#options.timeZone, 'Elevator code', { remaining: false });
    await this.#publishing.run(async () => {
      for (const chatId of this.#options.notifyChatIds) {
        await this.#publishTo(chatId, text).catch((error: unknown) =>
          this.#options.logger.warn('telegram notify failed', { chatId, error: describe(error) }));
      }
    });
  }

  /**
   * Edits the chat's code message while it is the last one there. Otherwise sends a new one,
   * pins it and deletes the old one, so the chat holds only the current code.
   */
  async #publishTo(chatId: string, text: string): Promise<void> {
    const { codeMessages, logger } = this.#options;
    const current = codeMessages.get(chatId);
    if (current?.last) {
      try {
        await this.call('editMessageText', { chat_id: chatId, message_id: current.messageId, ...messageBody(text) });
        return;
      } catch (error) {
        if (!(error instanceof TelegramApiError) || error.errorCode !== 400) throw error;
        if (/message is not modified/i.test(error.message)) return;
        // Most likely someone deleted it ("message to edit not found").
        logger.info('telegram code message cannot be edited, sending a new one', { chatId, error: describe(error) });
      }
    }
    const sent = await this.send(chatId, text);
    await codeMessages.set(chatId, sent.message_id);
    // Pinning needs an admin right in groups and channels; without it the code is still posted and edited.
    await this.call('pinChatMessage', { chat_id: chatId, message_id: sent.message_id, disable_notification: true })
      .catch((error: unknown) => logger.warn('telegram pin failed', { chatId, error: describe(error) }));
    if (current) await this.#retire(chatId, current.messageId);
  }

  /** Bots can delete a message only within 48 h of sending it; an older code message is just unpinned. */
  async #retire(chatId: string, messageId: number): Promise<void> {
    try {
      await this.call('deleteMessage', { chat_id: chatId, message_id: messageId });
    } catch {
      // Also fails if someone deleted or unpinned it already, which is fine.
      await this.call('unpinChatMessage', { chat_id: chatId, message_id: messageId }).catch(() => {});
    }
  }

  /** Every message in a notify chat counts, the bot's own included: the code message is edited only while it is last. */
  #seen(chat: TelegramMessage['chat'], messageId: number): void {
    const username = chat.username ? `@${chat.username}`.toLowerCase() : null;
    const chatId = this.#options.notifyChatIds.find((id) => id === String(chat.id) || id.toLowerCase() === username);
    if (chatId === undefined) return;
    this.#options.codeMessages.observe(chatId, messageId).catch((error: unknown) =>
      this.#options.logger.warn('telegram code message state not saved', { error: describe(error) }));
  }

  async #notifyAdmin(text: string): Promise<void> {
    const { adminUserId, logger } = this.#options;
    if (adminUserId === null) return;
    await this.send(adminUserId, text).catch((error: unknown) =>
      logger.warn('telegram admin notify failed', { error: describe(error) }));
  }

  async send(chatId: number | string, text: string): Promise<TelegramMessage> {
    const message = await this.call<TelegramMessage>('sendMessage', { chat_id: chatId, ...messageBody(text) });
    this.#seen(message.chat, message.message_id);
    return message;
  }

  async call<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    const timeoutMs = method === 'getUpdates' ? (POLL_TIMEOUT_SECONDS + 10) * 1000 : 15_000;
    const response = await fetch(`${this.#apiBase}/bot${this.#options.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.any([this.#abort.signal, AbortSignal.timeout(timeoutMs)]),
    });
    const payload = await response.json().catch(() => null) as
      { ok?: boolean; result?: T; description?: string; error_code?: number } | null;
    if (!payload?.ok) {
      throw new TelegramApiError(payload?.description ?? `HTTP ${response.status}`, payload?.error_code ?? response.status);
    }
    return payload.result as T;
  }
}

function messageBody(text: string): Record<string, unknown> {
  return { text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } };
}

export function formatCode(
  code: AccessCode,
  timeZone: string,
  title: string,
  options: { remaining?: boolean } = {},
): string {
  const until = formatTime(code.expiresAtUnix * 1000, timeZone);
  const left = options.remaining === false ? '' : ` (${formatDuration(code.remainingSeconds)} left)`;
  const stale = code.stale ? '\nASG marked this code as stale.' : '';
  return `${title}: <code>${code.code}</code>\nValid until ${until}${left}${stale}`;
}

function formatStatus(service: CodeService, timeZone: string): string {
  const status = service.status();
  const lines = [
    status.session === 'active' ? 'ASG session: active' : `ASG session: login required (${status.loginReason})`,
    status.code
      ? `Code valid until ${formatTime(Date.parse(status.code.expiresAt), timeZone)}`
      : 'No valid code cached',
  ];
  if (status.lastSyncAt) lines.push(`Last synced: ${formatTime(Date.parse(status.lastSyncAt), timeZone)}`);
  if (status.nextSyncAt) lines.push(`Next sync: ${formatTime(Date.parse(status.nextSyncAt), timeZone)}`);
  if (status.lastError) {
    lines.push(`Last error: ${escapeHtml(status.lastError.code)} at ${formatTime(Date.parse(status.lastError.at), timeZone)}`);
  }
  return lines.join('\n');
}

function helpText(isAdmin: boolean): string {
  const lines = [
    '/code: current elevator code',
    '/refresh: ask ASG again (at most every 30 s)',
    '/status: service and ASG session status',
  ];
  if (isAdmin) {
    lines.push(
      '',
      '/invite: one-time invite link for a new user (valid 24 h)',
      '/users: who can use the bot',
      '/revoke ID: remove a user',
      '/revoke invites: cancel unused invite links',
      '',
      '/login: send the ASG login SMS',
      '/otp 123456: finish the login',
      '/otp 123456 takeover: finish it and log out the ASG app elsewhere',
    );
  }
  return lines.join('\n');
}

function describeUser(user: { id: number; name: string; username: string | null }): string {
  const handle = user.username ? ` @${escapeHtml(user.username)}` : '';
  return `${escapeHtml(user.name)}${handle} (<code>${user.id}</code>)`;
}

function loginRequiredText(reason: string): string {
  const why = reason === 'PHONE_DETACHED' || reason === 'SESSION_EXPIRED'
    ? 'ASG ended this service\'s session (likely the ASG app logged in again with a takeover).'
    : 'The service has no ASG session.';
  return `${why} Codes cannot be updated until someone logs in: send /login.`;
}

function errorText(error: unknown): string {
  if (error instanceof ServiceError) {
    if (error.code === 'OTP_RATE_LIMITED') return `Wait ${error.retryAfterSeconds} s before asking for another SMS.`;
    if (error.code === 'PHONE_NOT_CONFIGURED') return 'ASG_PHONE is not set.';
    return `Error: ${escapeHtml(error.code)}`;
  }
  if (error instanceof AsgError) {
    if (error.code === 'LOGIN_REQUIRED' || error.code === 'SESSION_EXPIRED' || error.code === 'PHONE_DETACHED') {
      return 'No working ASG session. The admin has to send /login.';
    }
    if (error.code === 'NETWORK_ERROR') return 'Could not reach ASG. Try again in a minute.';
    return `ASG error: ${escapeHtml(error.message)}`;
  }
  return 'Something went wrong; see the service log.';
}

function formatTime(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  }).format(ms);
}

function formatDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function describe(error: unknown): string {
  // Never log the request URL: it contains the bot token.
  if (error instanceof TelegramApiError) return `${error.errorCode}: ${error.message}`;
  if (error instanceof Error) return error.name;
  return 'unknown';
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
