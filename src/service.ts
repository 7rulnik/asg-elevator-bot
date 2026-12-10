// Keeps the current code fresh, tracks session health and tells listeners
// (the Telegram bot) when the code changes or a new login is needed.

import { type AccessCode, type AsgClient, AsgError, LOGIN_REQUIRED_CODES } from './asg-client.ts';
import type { Logger } from './log.ts';

/** Like the app: at most one forced refresh per 30 s; extra requests get the cache. */
const FRESH_COOLDOWN_MS = 30_000;
/** Ask for the next code this long after the current one expires. */
const EXPIRY_GRACE_MS = 5_000;
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 900_000];
const OTP_REQUEST_INTERVAL_MS = 60_000;

export interface ServiceStatus {
  session: 'active' | 'login_required';
  /** Why a login is needed, e.g. SESSION_EXPIRED or PHONE_DETACHED. */
  loginReason: string | null;
  code: { expiresAt: string; remainingSeconds: number; stale: boolean; source: string | null } | null;
  lastSyncAt: string | null;
  lastError: { code: string; at: string } | null;
  nextSyncAt: string | null;
}

export interface CodeServiceOptions {
  client: AsgClient;
  logger: Logger;
  /** Registered phone number used for OTP login requests. */
  phone?: string;
  /** Extra check for a changed code between expiries; 0 turns it off. */
  syncIntervalMs: number;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

type CodeListener = (code: AccessCode) => void | Promise<void>;
type LoginListener = (reason: string) => void | Promise<void>;

export class ServiceError extends Error {
  readonly code: string;
  readonly retryAfterSeconds: number | undefined;

  constructor(code: string, retryAfterSeconds?: number) {
    super(code);
    this.name = 'ServiceError';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class CodeService {
  readonly #client: AsgClient;
  readonly #log: Logger;
  readonly #phone: string | undefined;
  readonly #syncIntervalMs: number;
  readonly #now: () => number;
  readonly #setTimer: (callback: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;

  #codeListeners: CodeListener[] = [];
  #loginListeners: LoginListener[] = [];
  #lastKnownCode: string | null = null;
  #lastCode: AccessCode | null = null;
  #lastFetchAt = 0;
  #lastSyncAt: number | null = null;
  #lastError: { code: string; at: number } | null = null;
  #loginReason: string | null = null;
  #failures = 0;
  #timer: unknown = null;
  #nextSyncAt: number | null = null;
  #lastOtpRequestAt = 0;
  #stopped = false;

  constructor(options: CodeServiceOptions) {
    this.#client = options.client;
    this.#log = options.logger;
    this.#phone = options.phone;
    this.#syncIntervalMs = options.syncIntervalMs;
    this.#now = options.now ?? Date.now;
    this.#setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.#clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  onCodeChange(listener: CodeListener): void {
    this.#codeListeners.push(listener);
  }

  onLoginRequired(listener: LoginListener): void {
    this.#loginListeners.push(listener);
  }

  get phoneConfigured(): boolean {
    return Boolean(this.#phone);
  }

  async start(): Promise<void> {
    this.#stopped = false;
    // A restart must not re-announce the code everyone already has.
    this.#lastKnownCode = await this.#client.lastKnownCode();
    if (!(await this.#client.hasSession())) {
      this.#requireLogin('LOGIN_REQUIRED');
      return;
    }
    await this.#sync(false);
  }

  stop(): void {
    this.#stopped = true;
    this.#cancelTimer();
  }

  /** Current code; `fresh` asks ASG unless it was asked in the last 30 s. */
  async getCode(options: { fresh?: boolean } = {}): Promise<AccessCode> {
    const fresh = options.fresh === true && this.#now() - this.#lastFetchAt >= FRESH_COOLDOWN_MS;
    try {
      const code = await this.#client.getCode({ fresh });
      this.#observe(code);
      return code;
    } catch (error) {
      this.#observeError(error);
      throw error;
    }
  }

  status(): ServiceStatus {
    const code = this.#lastCode;
    const remaining = code ? Math.floor(code.expiresAtUnix - this.#now() / 1000) : 0;
    return {
      session: this.#loginReason ? 'login_required' : 'active',
      loginReason: this.#loginReason,
      code: code && remaining > 0
        ? { expiresAt: code.expiresAt, remainingSeconds: remaining, stale: code.stale, source: code.source }
        : null,
      lastSyncAt: iso(this.#lastSyncAt),
      lastError: this.#lastError ? { code: this.#lastError.code, at: iso(this.#lastError.at)! } : null,
      nextSyncAt: iso(this.#nextSyncAt),
    };
  }

  /** Sends the normal ASG login SMS. Rate-limited so nobody can spam the phone. */
  async requestOtp(phone?: string): Promise<{ activeSession: boolean }> {
    const target = phone ?? this.#phone;
    if (!target) throw new ServiceError('PHONE_NOT_CONFIGURED');
    const wait = this.#lastOtpRequestAt + OTP_REQUEST_INTERVAL_MS - this.#now();
    if (wait > 0) throw new ServiceError('OTP_RATE_LIMITED', Math.ceil(wait / 1000));
    this.#lastOtpRequestAt = this.#now();
    const result = await this.#client.requestOtp(target);
    this.#log.info('login SMS requested', { activeSession: result.activeSession });
    return result;
  }

  /** Completes the SMS login, then fetches the code right away. */
  async verifyOtp(otp: string, options: { phone?: string; takeover?: boolean } = {}): Promise<AccessCode> {
    const target = options.phone ?? this.#phone;
    if (!target) throw new ServiceError('PHONE_NOT_CONFIGURED');
    await this.#client.verifyOtp(target, otp, { confirmTakeover: options.takeover === true });
    this.#log.info('logged in to ASG', { takeover: options.takeover === true });
    this.#loginReason = null;
    this.#failures = 0;
    this.#lastFetchAt = 0;
    return this.getCode({ fresh: true });
  }

  async #sync(fresh: boolean): Promise<void> {
    if (this.#stopped) return;
    try {
      await this.getCode({ fresh });
    } catch (error) {
      // #observeError has scheduled a retry or marked the session as lost.
      if (!(error instanceof AsgError)) this.#log.error('unexpected sync failure', { error: String(error) });
    }
  }

  #observe(code: AccessCode): void {
    this.#lastCode = code;
    if (!code.cached) {
      this.#lastFetchAt = this.#now();
      this.#lastSyncAt = this.#now();
      this.#failures = 0;
      this.#lastError = null;
      if (this.#loginReason) {
        this.#log.info('ASG session works again');
        this.#loginReason = null;
      }
      this.#log.info('code synced with ASG', { expiresAt: code.expiresAt, stale: code.stale });
    }
    // Cached reads (API polling, /code) must not keep pushing the next sync back.
    if (!code.cached || this.#timer === null) this.#scheduleAfterSuccess(code);
    if (code.code !== this.#lastKnownCode) {
      this.#lastKnownCode = code.code;
      this.#log.info('new code', { expiresAt: code.expiresAt });
      for (const listener of this.#codeListeners) this.#notify(() => listener(code));
    }
  }

  #observeError(error: unknown): void {
    const code = error instanceof AsgError ? error.code : 'INTERNAL_ERROR';
    this.#lastError = { code, at: this.#now() };
    if (LOGIN_REQUIRED_CODES.has(code)) {
      this.#requireLogin(code);
      return;
    }
    this.#failures += 1;
    const delay = RETRY_DELAYS_MS[Math.min(this.#failures, RETRY_DELAYS_MS.length) - 1]!;
    this.#log.warn('code sync failed', { error: error instanceof AsgError ? error.message : code, retryInSeconds: delay / 1000 });
    this.#schedule(delay);
  }

  #requireLogin(reason: string): void {
    this.#cancelTimer();
    if (this.#loginReason) return;
    this.#loginReason = reason;
    this.#log.warn('ASG login required', { reason });
    for (const listener of this.#loginListeners) this.#notify(() => listener(reason));
  }

  #scheduleAfterSuccess(code: AccessCode): void {
    const untilExpiry = code.expiresAtUnix * 1000 + EXPIRY_GRACE_MS - this.#now();
    const delay = this.#syncIntervalMs > 0 ? Math.min(untilExpiry, this.#syncIntervalMs) : untilExpiry;
    this.#schedule(Math.max(delay, 1_000));
  }

  #schedule(delayMs: number): void {
    this.#cancelTimer();
    if (this.#stopped) return;
    this.#nextSyncAt = this.#now() + delayMs;
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      this.#nextSyncAt = null;
      void this.#sync(true);
    }, delayMs);
  }

  #cancelTimer(): void {
    if (this.#timer !== null) this.#clearTimer(this.#timer);
    this.#timer = null;
    this.#nextSyncAt = null;
  }

  #notify(task: () => void | Promise<void>): void {
    Promise.resolve()
      .then(task)
      .catch((error: unknown) => this.#log.error('listener failed', { error: String(error) }));
  }
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}
