// Telegram users allowed to use the bot, added through one-time invite links.
// Kept in memory and written through to a private JSON file in /data.

import { createHash, randomBytes } from 'node:crypto';
import { isPlainObject, Mutex, readJsonFile, writeJsonFile } from './json-file.ts';

export const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export interface TelegramUser {
  id: number;
  name: string;
  username: string | null;
  addedAt: string;
}

interface Invite {
  /** SHA-256 of the token: the file alone is not enough to use an invite. */
  hash: string;
  expiresAt: string;
}

interface StoreFile {
  users: TelegramUser[];
  invites: Invite[];
}

export type RedeemResult = 'added' | 'already' | 'invalid';

export class UserStore {
  readonly path: string;
  #data: StoreFile;
  #now: () => number;
  #mutex = new Mutex();

  private constructor(path: string, data: StoreFile, now: () => number) {
    this.path = path;
    this.#data = data;
    this.#now = now;
  }

  static async open(path: string, now: () => number = Date.now): Promise<UserStore> {
    const raw = await readJsonFile(path);
    return new UserStore(path, raw === undefined ? { users: [], invites: [] } : parse(raw, path), now);
  }

  has(id: number): boolean {
    return this.#data.users.some((user) => user.id === id);
  }

  list(): TelegramUser[] {
    return this.#data.users.map((user) => ({ ...user }));
  }

  pendingInvites(): number {
    return this.#data.invites.filter((invite) => Date.parse(invite.expiresAt) > this.#now()).length;
  }

  /** A one-time token for a t.me deep link, valid for 24 h. */
  async createInvite(): Promise<{ token: string; expiresAt: string }> {
    return this.#mutex.run(async () => {
      const token = randomBytes(16).toString('base64url');
      const expiresAt = new Date(this.#now() + INVITE_TTL_MS).toISOString();
      this.#dropExpired();
      this.#data.invites.push({ hash: hash(token), expiresAt });
      await this.#save();
      return { token, expiresAt };
    });
  }

  /** Adds the user if the token is a live invite; the invite is then used up. */
  async redeem(token: string, user: { id: number; name: string; username: string | null }): Promise<RedeemResult> {
    return this.#mutex.run(async () => {
      if (this.has(user.id)) return 'already';
      if (!TOKEN_PATTERN.test(token)) return 'invalid';
      this.#dropExpired();
      const index = this.#data.invites.findIndex((invite) => invite.hash === hash(token));
      if (index === -1) return 'invalid';
      this.#data.invites.splice(index, 1);
      this.#data.users.push({ ...user, addedAt: new Date(this.#now()).toISOString() });
      await this.#save();
      return 'added';
    });
  }

  async remove(id: number): Promise<TelegramUser | null> {
    return this.#mutex.run(async () => {
      const index = this.#data.users.findIndex((user) => user.id === id);
      if (index === -1) return null;
      const [removed] = this.#data.users.splice(index, 1);
      await this.#save();
      return removed!;
    });
  }

  /** Cancels every invite that has not been used yet. */
  async revokeInvites(): Promise<number> {
    return this.#mutex.run(async () => {
      const count = this.pendingInvites();
      this.#data.invites = [];
      await this.#save();
      return count;
    });
  }

  #dropExpired(): void {
    this.#data.invites = this.#data.invites.filter((invite) => Date.parse(invite.expiresAt) > this.#now());
  }

  async #save(): Promise<void> {
    await writeJsonFile(this.path, this.#data);
  }
}

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function parse(raw: unknown, path: string): StoreFile {
  const invalid = () => new Error(`${path} is not a valid Telegram users file`);
  if (!isPlainObject(raw) || !Array.isArray(raw.users)) throw invalid();
  const users = raw.users.map((user: unknown) => {
    if (!isPlainObject(user) || !Number.isSafeInteger(user.id)) throw invalid();
    return {
      id: user.id as number,
      name: typeof user.name === 'string' ? user.name : String(user.id),
      username: typeof user.username === 'string' ? user.username : null,
      addedAt: typeof user.addedAt === 'string' ? user.addedAt : new Date(0).toISOString(),
    };
  });
  const invites = (Array.isArray(raw.invites) ? raw.invites : [])
    .filter((invite: unknown): invite is Invite => isPlainObject(invite)
      && typeof invite.hash === 'string' && typeof invite.expiresAt === 'string');
  return { users, invites };
}
