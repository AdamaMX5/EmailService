import express from 'express';
import cors from 'cors';
import emailRoutes from './routes/email.routes.js';
import adminRoutes from './routes/admin.routes.js';

function _getCorsSettings() {
  const originsEnv = process.env.CORS_ORIGINS ?? '';
  const origins = originsEnv
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  if (origins.length === 0) {
    console.warn('CORS_ORIGINS is not set — all origins are blocked by default');
  }

  const parseMethods = (env) =>
    env ? env.split(',').map((m) => m.trim()).filter(Boolean) : ['*'];
  const parseHeaders = (env) =>
    env ? env.split(',').map((h) => h.trim()).filter(Boolean) : ['*'];

  return {
    origin: origins,
    methods: parseMethods(process.env.CORS_METHODS),
    allowedHeaders: parseHeaders(process.env.CORS_HEADERS),
    credentials: (process.env.CORS_ALLOW_CREDENTIALS ?? 'true') === 'true',
  };
}

const app = express();

app.use(cors(_getCorsSettings()));
app.use(express.json());

// Root endpoint for health checks
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'email-service', version: '1.0.0', timestamp: new Date().toISOString() });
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
