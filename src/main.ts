// Service entry point: background code sync + HTTP API + optional Telegram bot.

import { AsgClient } from './asg-client.ts';
import { CodeMessages } from './code-messages.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createApiServer } from './http-api.ts';
import { consoleLogger as log } from './log.ts';
import { CodeService } from './service.ts';
import { TelegramBot } from './telegram.ts';
import { UserStore } from './user-store.ts';

let config;
try {
  config = loadConfig();
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  log.error(`config: ${error.message}`);
  process.exit(2);
}

const client = new AsgClient({ sessionPath: config.sessionFile });
const service = new CodeService({
  client,
  logger: log,
  phone: config.phone,
  syncIntervalMs: config.syncIntervalMs,
});

const bot = config.telegram
  ? new TelegramBot({
    token: config.telegram.token,
    adminUserId: config.telegram.adminUserId,
    notifyChatIds: config.telegram.notifyChatIds,
    codeMessages: await CodeMessages.open(config.telegram.codeMessagesFile),
    users: await UserStore.open(config.telegram.usersFile),
    service,
    logger: log,
    timeZone: config.timeZone,
  })
  : null;

const server = createApiServer({ service, logger: log, apiToken: config.apiToken });
server.listen(config.httpPort, config.httpHost, () => {
  log.info('HTTP API listening', {
    host: config.httpHost,
    port: config.httpPort,
    api: config.apiToken ? 'enabled' : 'disabled (set API_TOKEN)',
  });
});

if (bot) {
  bot.start();
  log.info('Telegram bot started', {
    admin: config.telegram!.adminUserId === null ? 'not set' : 'set',
    notifyChats: config.telegram!.notifyChatIds.length,
  });
  if (config.telegram!.adminUserId === null) {
    log.warn('TELEGRAM_ADMIN_USER_ID is not set: message the bot to learn your id, set it and restart');
  }
} else {
  log.info('Telegram bot disabled (set TELEGRAM_BOT_TOKEN)');
}

await service.start();

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info('shutting down', { signal });
  service.stop();
  server.close();
  server.closeAllConnections();
  await bot?.stop();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
