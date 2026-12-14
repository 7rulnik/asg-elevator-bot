// Configuration from environment variables. Secrets may also come from files
// (API_TOKEN_FILE, TELEGRAM_BOT_TOKEN_FILE), e.g. Docker secrets.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface Config {
  sessionFile: string;
  phone: string | undefined;
  syncIntervalMs: number;
  httpHost: string;
  httpPort: number;
  apiToken: string | undefined;
  timeZone: string;
  telegram: {
    token: string;
    /** The one Telegram user who manages the bot and its users. */
    adminUserId: number | null;
    /** Users added with invite links; lives next to the session file. */
    usersFile: string;
    notifyChatIds: string[];
    /** The message to edit in each notify chat; lives next to the session file. */
    codeMessagesFile: string;
  } | null;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const timeZone = env.TZ && isTimeZone(env.TZ) ? env.TZ : 'Asia/Tbilisi';
  const apiToken = secret(env, 'API_TOKEN');
  if (apiToken !== undefined && apiToken.length < 16) {
    throw new ConfigError('API_TOKEN must be at least 16 characters (try: openssl rand -hex 32)');
  }
  const botToken = secret(env, 'TELEGRAM_BOT_TOKEN');
  const phone = env.ASG_PHONE?.trim() || undefined;
  if (phone !== undefined && !/^\+?[0-9]{6,15}$/.test(phone)) {
    throw new ConfigError('ASG_PHONE must be the registered number, digits only');
  }
  const sessionFile = resolve(env.ASG_SESSION_FILE ?? 'data/asg-session.json');
  return {
    sessionFile,
    phone,
    syncIntervalMs: integer(env, 'ASG_SYNC_INTERVAL_MINUTES', 360, 0, 24 * 60) * 60_000,
    httpHost: env.HTTP_HOST?.trim() || '127.0.0.1',
    httpPort: integer(env, 'HTTP_PORT', 8080, 1, 65535),
    apiToken,
    timeZone,
    telegram: botToken
      ? {
        token: botToken,
        adminUserId: userId(env, 'TELEGRAM_ADMIN_USER_ID'),
        usersFile: join(dirname(sessionFile), 'telegram-users.json'),
        notifyChatIds: list(env.TELEGRAM_NOTIFY_CHAT_IDS),
        codeMessagesFile: join(dirname(sessionFile), 'telegram-code-messages.json'),
      }
      : null,
  };
}

function secret(env: Env, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  const value = file ? readFileSync(file, 'utf8') : env[name];
  return value?.trim() || undefined;
}

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function list(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

function userId(env: Env, name: string): number | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  if (!/^[0-9]{1,16}$/.test(raw)) throw new ConfigError(`${name} must be one numeric Telegram user id`);
  return Number(raw);
}

function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}
