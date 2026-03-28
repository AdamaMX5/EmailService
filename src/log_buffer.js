import { AsyncLocalStorage } from 'async_hooks';

export const requestIdStorage = new AsyncLocalStorage();

const MAX_BUFFER = 2000;
const logBuffer = [];

const LOG_LEVELS = {
  DEBUG: 10,
  INFO: 20,
  WARNING: 30,
  ERROR: 40,
  CRITICAL: 50,
};

export function addLog(level, message) {
  if (logBuffer.length >= MAX_BUFFER) {
    logBuffer.shift();
  }
  logBuffer.push({
    ts: new Date().toISOString(),
    level,
    message: String(message),
    request_id: requestIdStorage.getStore() ?? null,
  });
}

export function queryLogs(minutes = 5, minLevel = null, limit = 200, offset = 0) {
  const cutoff = new Date(Date.now() - minutes * 60 * 1000);
  const minLevelNum = minLevel ? (LOG_LEVELS[minLevel.toUpperCase()] ?? 0) : 0;

  const filtered = logBuffer.filter((entry) => {
    if (new Date(entry.ts) < cutoff) return false;
    if (minLevelNum && (LOG_LEVELS[entry.level] ?? 0) < minLevelNum) return false;
    return true;
  });

  return {
    logs: filtered.slice(offset, offset + limit),
    total: filtered.length,
  };
}

/** Empties the buffer – intended for tests only. */
export function clearLogs() {
  logBuffer.length = 0;
}
