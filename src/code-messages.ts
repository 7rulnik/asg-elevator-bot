// The pinned message with the current code in each notify chat. While it is the
// last message in the chat, a new code edits it; once anything else is posted
// after it, the next code is posted (and pinned) as a new message. Kept in a
// private JSON file in /data, so a restart does not lose track of it.

import { isPlainObject, Mutex, readJsonFile, writeJsonFile } from './json-file.ts';

export interface CodeMessage {
  messageId: number;
  /** Nothing has been posted after it, so a new code can edit it. */
  last: boolean;
}

export class CodeMessages {
  readonly path: string;
  #messages: Map<string, CodeMessage>;
  /** Newest message id seen in each chat, so a message that arrives while a code is being sent still counts. */
  #latest = new Map<string, number>();
  #mutex = new Mutex();

  private constructor(path: string, messages: Map<string, CodeMessage>) {
    this.path = path;
    this.#messages = messages;
  }

  static async open(path: string): Promise<CodeMessages> {
    const raw = await readJsonFile(path);
    return new CodeMessages(path, raw === undefined ? new Map() : parse(raw, path));
  }

  /** The code message in a notify chat, as the chat is configured. */
  get(chatId: string): CodeMessage | undefined {
    const message = this.#messages.get(chatId);
    return message && { ...message };
  }

  /** Records a message in the chat: one newer than the code message means the next code is posted, not edited. */
  observe(chatId: string, messageId: number): Promise<void> {
    if (messageId > (this.#latest.get(chatId) ?? 0)) this.#latest.set(chatId, messageId);
    const current = this.#messages.get(chatId);
    if (!current?.last || messageId <= current.messageId) return Promise.resolve();
    current.last = false;
    return this.#save();
  }

  /** Remembers a newly sent code message; it is the last one unless something newer is already in the chat. */
  set(chatId: string, messageId: number): Promise<void> {
    this.#messages.set(chatId, { messageId, last: messageId >= (this.#latest.get(chatId) ?? 0) });
    return this.#save();
  }

  #save(): Promise<void> {
    // Each write takes the state at the time it runs, so the last write wins with the newest state.
    return this.#mutex.run(() => writeJsonFile(this.path, { messages: Object.fromEntries(this.#messages) }));
  }
}

function parse(raw: unknown, path: string): Map<string, CodeMessage> {
  if (!isPlainObject(raw) || !isPlainObject(raw.messages)) {
    throw new Error(`${path} is not a valid Telegram code messages file`);
  }
  const messages = new Map<string, CodeMessage>();
  for (const [chatId, message] of Object.entries(raw.messages)) {
    if (isPlainObject(message) && Number.isSafeInteger(message.messageId)) {
      messages.set(chatId, { messageId: message.messageId as number, last: message.last === true });
    }
  }
  return messages;
}
