// HTTP API for other services and automations. Every /api route needs
// `Authorization: Bearer <API_TOKEN>`; /health is open for container checks.

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { AsgError, LOGIN_REQUIRED_CODES } from './asg-client.ts';
import type { Logger } from './log.ts';
import { type CodeService, ServiceError } from './service.ts';

const MAX_BODY_BYTES = 4096;

export interface ApiOptions {
  service: CodeService;
  logger: Logger;
  /** Without a token every /api route is refused. */
  apiToken: string | undefined;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;

  constructor(status: number, code: string, headers: Record<string, string> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

type Handler = (body: Record<string, unknown>) => Promise<unknown>;

export function createApiServer(options: ApiOptions): Server {
  const { service, logger } = options;
  const expected = options.apiToken ? digest(options.apiToken) : null;

  const routes: Record<string, Record<string, Handler>> = {
    '/api/status': { GET: async () => service.status() },
    '/api/code': { GET: async () => service.getCode() },
    '/api/code/refresh': { POST: async () => service.getCode({ fresh: true }) },
    '/api/login/request-otp': {
      POST: async (body) => service.requestOtp(optionalString(body, 'phone', /^\+?[0-9]{6,15}$/)),
    },
    '/api/login/verify-otp': {
      POST: async (body) => {
        const otp = optionalString(body, 'otp', /^[0-9]{4,8}$/);
        if (!otp) throw new HttpError(400, 'OTP_REQUIRED');
        if (body.takeover !== undefined && typeof body.takeover !== 'boolean') {
          throw new HttpError(400, 'INVALID_TAKEOVER');
        }
        const code = await service.verifyOtp(otp, {
          phone: optionalString(body, 'phone', /^\+?[0-9]{6,15}$/),
          takeover: body.takeover === true,
        });
        return { authenticated: true, code };
      },
    },
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname.replace(/\/+$/, '') || '/';
    if (path === '/health') {
      send(response, 200, { status: 'ok' });
      return;
    }
    const route = routes[path];
    if (!route) throw new HttpError(404, 'NOT_FOUND');
    if (!expected) throw new HttpError(403, 'API_TOKEN_NOT_CONFIGURED');
    const header = request.headers.authorization ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match || !timingSafeEqual(digest(match[1]!), expected)) {
      throw new HttpError(401, 'UNAUTHORIZED', { 'WWW-Authenticate': 'Bearer' });
    }
    const method = request.method ?? 'GET';
    const handler = route[method] ?? (method === 'HEAD' ? route.GET : undefined);
    if (!handler) throw new HttpError(405, 'METHOD_NOT_ALLOWED', { Allow: Object.keys(route).join(', ') });
    const body = method === 'POST' ? await readJson(request) : {};
    send(response, 200, await handler(body));
  };

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      const { status, code, headers, retryAfter } = toHttpError(error);
      if (status >= 500 && !(error instanceof AsgError)) {
        logger.error('API request failed', { path: request.url, error: String(error) });
      }
      const extra: Record<string, string> = retryAfter === undefined ? {} : { 'Retry-After': String(retryAfter) };
      send(response, status, retryAfter === undefined ? { error: code } : { error: code, retryAfter },
        { ...headers, ...extra });
    });
  });
}

function toHttpError(error: unknown): { status: number; code: string; headers: Record<string, string>; retryAfter?: number } {
  if (error instanceof HttpError) return { status: error.status, code: error.code, headers: error.headers };
  if (error instanceof ServiceError) {
    if (error.code === 'OTP_RATE_LIMITED') {
      return { status: 429, code: error.code, headers: {}, retryAfter: error.retryAfterSeconds };
    }
    return { status: 409, code: error.code, headers: {} };
  }
  if (error instanceof AsgError) {
    // ASG refused or failed; the caller can't fix it by changing the request.
    const status = LOGIN_REQUIRED_CODES.has(error.code) ? 503 : 502;
    return { status, code: error.code, headers: {} };
  }
  return { status: 500, code: 'INTERNAL_ERROR', headers: {} };
}

function send(response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  response.end(body);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'BODY_TOO_LARGE');
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw === '') return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'INVALID_JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'INVALID_JSON');
  return value as Record<string, unknown>;
}

function optionalString(body: Record<string, unknown>, key: string, pattern: RegExp): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !pattern.test(text.trim())) {
    throw new HttpError(400, `INVALID_${key.toUpperCase()}`);
  }
  return text.trim();
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}
