// ASG (api.asg.ge) protocol client: the requests the ASG Android app 3.0.19 makes.

import { isPlainObject, Mutex, readJsonFile, writeJsonFile } from './json-file.ts';

export const API_BASE = 'https://api.asg.ge';
const MAX_RESPONSE_BYTES = 1_048_576;
const REQUEST_TIMEOUT_MS = 20_000;

export class AsgError extends Error {
  readonly code: string;
  readonly httpStatus: number | undefined;
  /** Error code ASG sent, when `code` is a more general one such as SESSION_EXPIRED. */
  readonly upstreamCode: string | undefined;

  constructor(code: string, httpStatus?: number, upstreamCode?: string) {
    super(upstreamCode ? `${code} (${upstreamCode})` : code);
    this.name = 'AsgError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.upstreamCode = upstreamCode;
  }
}

/** Errors that mean the ASG session is gone and someone has to log in again. */
export const LOGIN_REQUIRED_CODES: ReadonlySet<string> = new Set([
  'LOGIN_REQUIRED',
  'SESSION_EXPIRED',
  'PHONE_DETACHED',
]);

type Json = Record<string, unknown>;

/** Sends one POST to ASG. `body: null` means an empty request body. */
export type Transport = (path: string, body: Json | null, accessToken: string | null) => Promise<Json>;

export interface CachedCode {
  code: string;
  /** Unix seconds, as ASG sends it. */
  expiresAt: number;
  source: string | null;
  stale: boolean;
  qr?: string;
}

interface SessionState {
  accessToken?: string;
  refreshToken?: string;
  cachedCode?: CachedCode;
  [key: string]: unknown;
}

export interface AccessCode {
  code: string;
  /** UTC, ISO 8601. */
  expiresAt: string;
  expiresAtUnix: number;
  remainingSeconds: number;
  /** True when served from the session file without asking ASG. */
  cached: boolean;
  source: string | null;
  stale: boolean;
  qr: string | null;
}

function errorCode(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    for (const key of ['reason', 'errorCode']) {
      const value = (body as Json)[key];
      if (typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value)) return value;
    }
  }
  return fallback;
}

export const httpTransport: Transport = async (path, body, accessToken) => {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  let response: Response;
  let raw: string;
  try {
    response = await fetch(API_BASE + path, {
      method: 'POST',
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      // Never forward account credentials to a redirect target.
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    raw = await response.text();
  } catch {
    throw new AsgError('NETWORK_ERROR');
  }
  if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) throw new AsgError('RESPONSE_TOO_LARGE');
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = undefined;
  }
  if (!response.ok) {
    throw new AsgError(errorCode(payload, `HTTP_${response.status}`), response.status);
  }
  if (payload === undefined) throw new AsgError('INVALID_JSON_RESPONSE');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new AsgError('INVALID_RESPONSE');
  }
  return payload as Json;
};

function requireSuccess(body: Json): Json {
  const status = body.status;
  if (status !== 0 && status !== '0') throw new AsgError(errorCode(body, 'ASG_REJECTED_REQUEST'));
  return body;
}

/**
 * Whether a failed fetch says nothing about the cached code itself, so a still
 * valid cached code may be kept. Network blips and lost sessions do not make
 * the elevator code wrong; an ASG verdict about the code does.
 */
function keepsCachedCode(error: AsgError): boolean {
  if (error.code === 'PHONE_DETACHED') return false;
  if (LOGIN_REQUIRED_CODES.has(error.code)) return true;
  if (['NETWORK_ERROR', 'RESPONSE_TOO_LARGE', 'INVALID_JSON_RESPONSE', 'INVALID_RESPONSE',
    'INCOMPLETE_LOGIN_RESPONSE'].includes(error.code)) return true;
  return error.httpStatus === 429 || (error.httpStatus ?? 0) >= 500;
}

export interface AsgClientOptions {
  sessionPath: string;
  transport?: Transport;
  /** Milliseconds since the epoch. */
  now?: () => number;
}

/**
 * One client per session file, one process per session file: requests are
 * serialized in-process so refresh-token rotation never races. The file is
 * re-read on every operation, so it may be replaced while the process runs.
 */
export class AsgClient {
  readonly sessionPath: string;
  #transport: Transport;
  #now: () => number;
  #mutex = new Mutex();

  constructor(options: AsgClientOptions) {
    this.sessionPath = options.sessionPath;
    this.#transport = options.transport ?? httpTransport;
    this.#now = options.now ?? Date.now;
  }

  async hasSession(): Promise<boolean> {
    return this.#mutex.run(async () => {
      const state = await this.#load();
      return typeof state.accessToken === 'string' && state.accessToken !== '';
    });
  }

  /** The last code ASG gave us, valid or not, without any network request. */
  async lastKnownCode(): Promise<string | null> {
    return this.#mutex.run(async () => (await this.#load()).cachedCode?.code ?? null);
  }

  async importTokens(accessToken: string | undefined, refreshToken: string | undefined): Promise<void> {
    await this.#mutex.run(async () => {
      await this.#replaceSession({ accessToken, refreshToken });
    });
  }

  async requestOtp(phone: string): Promise<{ activeSession: boolean }> {
    const result = requireSuccess(await this.#transport('/api/auth/register', { phone }, null));
    return { activeSession: result.activeSession === true };
  }

  async verifyOtp(phone: string, otp: string, options: { confirmTakeover?: boolean } = {}): Promise<void> {
    const body: Json = { phone, otp };
    // Replacing an existing session signs the phone app out; only on request.
    if (options.confirmTakeover) body.confirmTakeover = true;
    await this.#mutex.run(async () => {
      const result = requireSuccess(await this.#transport('/api/auth/verify-otp', body, null));
      await this.#replaceSession(result);
    });
  }

  async loginPassword(personalId: string, password: string): Promise<void> {
    await this.#mutex.run(async () => {
      const result = requireSuccess(
        await this.#transport('/api/auth/login', { pid: personalId, password }, null),
      );
      await this.#replaceSession(result);
    });
  }

  /** Returns the cached code until ASG's expiry; `fresh` always asks ASG. */
  async getCode(options: { fresh?: boolean } = {}): Promise<AccessCode> {
    return this.#mutex.run(async () => {
      const state = await this.#load();
      if (!options.fresh && state.cachedCode) {
        try {
          return this.#publicCode(state.cachedCode, true);
        } catch {
          // Expired or unreadable: fetch a new one.
        }
      }
      let entry: CachedCode;
      let result: AccessCode;
      try {
        const body = requireSuccess(await this.#authenticatedPost(state, '/api/codes/access-code'));
        const expiry = body.expiry;
        entry = {
          code: String(body.code ?? ''),
          expiresAt: (expiry && typeof expiry === 'object' ? (expiry as Json).timestamp : undefined) as number,
          source: typeof body.source === 'string' ? body.source : null,
          stale: body.stale === true,
        };
        if (typeof body.qr === 'string' && body.qr.length <= 4096) entry.qr = body.qr;
        result = this.#publicCode(entry, false);
      } catch (error) {
        if (error instanceof AsgError && !keepsCachedCode(error) && state.cachedCode) {
          // ASG said something about the code: do not keep serving a stale one.
          delete state.cachedCode;
          await this.#save(state);
        }
        throw error;
      }
      state.cachedCode = entry;
      await this.#save(state);
      return result;
    });
  }

  async #authenticatedPost(state: SessionState, path: string): Promise<Json> {
    if (!state.accessToken) throw new AsgError('LOGIN_REQUIRED');
    try {
      return await this.#transport(path, null, state.accessToken);
    } catch (error) {
      if (!(error instanceof AsgError) || error.httpStatus !== 401 || error.code === 'PHONE_DETACHED') {
        throw error;
      }
    }
    if (!state.refreshToken) throw new AsgError('LOGIN_REQUIRED');
    // One refresh and one retry, like the app; never loop.
    let refreshed: Json;
    try {
      refreshed = await this.#transport('/api/auth/refresh-token', { refreshToken: state.refreshToken }, null);
    } catch (error) {
      if (error instanceof AsgError && error.httpStatus !== undefined && error.httpStatus >= 400
        && error.httpStatus < 500 && error.httpStatus !== 429) {
        throw new AsgError('SESSION_EXPIRED', error.httpStatus, error.code);
      }
      throw error;
    }
    if (refreshed.status !== undefined && refreshed.status !== 0 && refreshed.status !== '0') {
      throw new AsgError('SESSION_EXPIRED', undefined, errorCode(refreshed, 'REFRESH_REJECTED'));
    }
    await this.#saveTokens(state, refreshed);
    try {
      return await this.#transport(path, null, state.accessToken);
    } catch (error) {
      if (error instanceof AsgError && error.httpStatus === 401 && error.code !== 'PHONE_DETACHED') {
        throw new AsgError('SESSION_EXPIRED', 401, error.code);
      }
      throw error;
    }
  }

  #publicCode(value: CachedCode, cached: boolean): AccessCode {
    if (typeof value.code !== 'string' || !/^[0-9]{6}$/.test(value.code)) {
      throw new AsgError('INVALID_ACCESS_CODE');
    }
    // ASG sends Unix seconds; the app's own cache uses milliseconds. Reject those.
    const expiry = value.expiresAt;
    if (!Number.isInteger(expiry) || expiry < 1_000_000_000 || expiry >= 10_000_000_000) {
      throw new AsgError('INVALID_EXPIRY_TIMESTAMP');
    }
    const remaining = Math.floor(expiry - this.#now() / 1000);
    if (remaining <= 0) throw new AsgError('CODE_EXPIRED');
    return {
      code: value.code,
      expiresAt: new Date(expiry * 1000).toISOString(),
      expiresAtUnix: expiry,
      remainingSeconds: remaining,
      cached,
      source: typeof value.source === 'string' ? value.source : null,
      stale: value.stale === true,
      qr: typeof value.qr === 'string' ? value.qr : null,
    };
  }

  async #replaceSession(tokens: Json): Promise<void> {
    await this.#saveTokens({}, tokens);
  }

  async #saveTokens(state: SessionState, result: Json): Promise<void> {
    const { accessToken, refreshToken } = result;
    if (typeof accessToken !== 'string' || !accessToken.trim()
      || typeof refreshToken !== 'string' || !refreshToken.trim()) {
      throw new AsgError('INCOMPLETE_LOGIN_RESPONSE');
    }
    state.accessToken = accessToken;
    state.refreshToken = refreshToken;
    await this.#save(state);
  }

  async #load(): Promise<SessionState> {
    const state = await readJsonFile(this.sessionPath);
    if (state === undefined) return {};
    if (!isPlainObject(state)) throw new AsgError('INVALID_SESSION_FILE');
    return state as SessionState;
  }

  async #save(state: SessionState): Promise<void> {
    await writeJsonFile(this.sessionPath, state);
  }
}
