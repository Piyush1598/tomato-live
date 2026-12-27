function formatLog(level, message, meta = {}) {
  return JSON.stringify({
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...meta,
  });
}

export const logger = {
  info(message, meta) {
    if (process.env.LOG_LEVEL === 'silent') return;
    console.log(formatLog('info', message, meta));
  },
  warn(message, meta) {
    if (process.env.LOG_LEVEL === 'silent') return;
    console.warn(formatLog('warn', message, meta));
  },
  error(message, meta) {
    if (process.env.LOG_LEVEL === 'silent') return;
    console.error(formatLog('error', message, meta));
  },
};
