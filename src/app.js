import express from 'express';
import { randomUUID } from 'crypto';
import emailRoutes from './routes/email.routes.js';
import adminRoutes from './routes/admin.routes.js';
import { requestIdStorage, addLog } from './log_buffer.js';

// Patch console methods to capture all output in the in-memory log buffer
const _origLog = console.log;
const _origWarn = console.warn;
const _origError = console.error;
const _origDebug = console.debug;
console.log = (...args) => { addLog('INFO', args.join(' ')); _origLog(...args); };
console.warn = (...args) => { addLog('WARNING', args.join(' ')); _origWarn(...args); };
console.error = (...args) => { addLog('ERROR', args.join(' ')); _origError(...args); };
console.debug = (...args) => { addLog('DEBUG', args.join(' ')); _origDebug(...args); };

const app = express();

app.use(express.json());

// Assign a unique request ID to every request via AsyncLocalStorage
app.use((req, res, next) => {
  const reqId = randomUUID();
  res.setHeader('X-Request-ID', reqId);
  requestIdStorage.run(reqId, next);
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'email-service', timestamp: new Date().toISOString() });
});

app.use('/api/emails', emailRoutes);
app.use('/admin', adminRoutes);

app.use((req, res) => {
  res.status(404).json({ error: 'Not Found', message: 'Route not found' });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Internal Server Error', message: err.message });
});

export default app;
