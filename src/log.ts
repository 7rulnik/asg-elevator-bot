// Minimal structured logger. Never pass codes, OTPs or tokens to it.

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

function write(level: string, message: string, fields?: Record<string, unknown>): void {
  const extra = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : '';
  const line = `${new Date().toISOString()} ${level} ${message}${extra}`;
  if (level === 'ERROR') console.error(line);
  else console.log(line);
}

export const consoleLogger: Logger = {
  info: (message, fields) => write('INFO', message, fields),
  warn: (message, fields) => write('WARN', message, fields),
  error: (message, fields) => write('ERROR', message, fields),
};

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
