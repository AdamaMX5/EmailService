import 'dotenv/config';
import { connectDB } from './src/db/mongoose.js';
import { fetchPublicKey } from './src/middleware/jwtAuth.js';
import { startEmailQueue } from './src/cron/emailQueue.cron.js';
import app from './src/app.js';

const PORT = process.env.PORT || 3000;

async function start() {
  await connectDB();

  try {
    await fetchPublicKey();
    console.log('JWT public key cached');
  } catch (error) {
    console.warn('Failed to fetch JWT public key on startup:', error.message);
  }

  startEmailQueue();

  app.listen(PORT, () => {
    console.log(`EmailService running on port ${PORT}`);
  });
}

start().catch((error) => {
  console.error('Startup failed:', error);
  process.exit(1);
});
