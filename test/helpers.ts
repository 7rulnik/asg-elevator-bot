import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { AsgClient, type Transport } from '../src/asg-client.ts';

export const NOW_S = 1_800_000_000;
export const NOW_MS = NOW_S * 1000;

type Json = Record<string, unknown>;

export function success(updates: Json = {}): Json {
  return { status: 0, code: '123456', expiry: { timestamp: NOW_S + 86400 }, ...updates };
}

export interface FakeTransport extends Transport {
  calls: Array<[string, Json | null, string | null]>;
  responses: Array<Json | Error>;
}

export function fakeTransport(...responses: Array<Json | Error>): FakeTransport {
  const transport = (async (path, body, token) => {
    transport.calls.push([path, body, token]);
    const next = transport.responses.shift();
    if (next === undefined) throw new Error(`Unexpected extra API request: ${path}`);
    if (next instanceof Error) throw next;
    return next;
  }) as FakeTransport;
  transport.calls = [];
  transport.responses = responses;
  return transport;
}

export async function tempSessionPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'asg-test-'));
  after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'test.session.json');
}

export async function loggedInClient(
  path: string,
  transport: Transport,
  now: () => number = () => NOW_MS,
): Promise<AsgClient> {
  const client = new AsgClient({ sessionPath: path, transport, now });
  await client.importTokens('old-access', 'old-refresh');
  return client;
}
