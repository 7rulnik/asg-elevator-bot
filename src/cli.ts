// Command-line client for local use. While the service is running, use its
// API or bot instead: two processes refreshing the same session can race.

import { parseArgs } from 'node:util';
import { AsgClient, AsgError } from './asg-client.ts';

const USAGE = `Usage: node src/cli.ts <command> [options]

Commands:
  code [--fresh]                     Print an unexpired code as JSON
  request-otp [--phone N]            Send the ASG login SMS
  verify-otp [--phone N] [--takeover]
                                     Finish the login; prompts for the SMS code
  login --pid ID                     Log in with portal personal ID + password (prompt)
  import-tokens                      Read ASG_ACCESS_TOKEN and ASG_REFRESH_TOKEN from env

Session file: $ASG_SESSION_FILE or --session (default data/asg-session.json).
Phone: --phone or $ASG_PHONE.`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    session: { type: 'string' },
    phone: { type: 'string' },
    pid: { type: 'string' },
    fresh: { type: 'boolean', default: false },
    takeover: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

const command = positionals[0];
if (values.help || !command) {
  console.log(USAGE);
  process.exit(command || values.help ? 0 : 1);
}

const client = new AsgClient({
  sessionPath: values.session ?? process.env.ASG_SESSION_FILE ?? 'data/asg-session.json',
});
const phone = values.phone ?? process.env.ASG_PHONE;

function needPhone(): string {
  if (!phone) fail('Pass --phone or set ASG_PHONE.');
  return phone;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

try {
  let result: unknown;
  switch (command) {
    case 'code':
      result = await client.getCode({ fresh: values.fresh });
      break;
    case 'request-otp':
      result = await client.requestOtp(needPhone());
      break;
    case 'verify-otp': {
      const target = needPhone();
      await client.verifyOtp(target, await promptHidden('ASG login SMS code: '), { confirmTakeover: values.takeover });
      result = { authenticated: true };
      break;
    }
    case 'login': {
      if (!values.pid) fail('Pass --pid.');
      await client.loginPassword(values.pid, await promptHidden('ASG portal password: '));
      result = { authenticated: true };
      break;
    }
    case 'import-tokens':
      await client.importTokens(process.env.ASG_ACCESS_TOKEN, process.env.ASG_REFRESH_TOKEN);
      result = { authenticated: true };
      break;
    default:
      fail(`Unknown command: ${command}\n\n${USAGE}`);
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  if (error instanceof AsgError) fail(`ASG error: ${error.message}`);
  throw error;
}

/** Reads one line without echoing it (falls back to a plain line when piped). */
async function promptHidden(question: string): Promise<string> {
  const { stdin, stdout } = process;
  stdout.write(question);
  if (!stdin.isTTY) {
    let data = '';
    for await (const chunk of stdin) {
      data += chunk;
      if (data.includes('\n')) break;
    }
    return data.split('\n')[0]!.trim();
  }
  return new Promise((resolvePrompt) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\u0003') {
          stdout.write('\n');
          process.exit(130);
        }
        if (char === '\r' || char === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write('\n');
          resolvePrompt(value.trim());
          return;
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on('data', onData);
  });
}
