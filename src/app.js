import express from 'express';
import emailRoutes from './routes/email.routes.js';
import adminRoutes from './routes/admin.routes.js';

const app = express();

app.use(express.json());

// Root endpoint for health checks
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'email-service', version: '1.0.0', timestamp: new Date().toISOString() });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'email-service', timestamp: new Date().toISOString() });
});

app.use('/emails', emailRoutes);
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
