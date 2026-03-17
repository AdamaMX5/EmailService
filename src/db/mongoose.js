import mongoose from 'mongoose';

export async function connectDB(uri) {
  const conn = await mongoose.connect(uri || process.env.MONGODB_URI);
  console.log(`MongoDB connected: ${conn.connection.host}`);
  return conn;
}

export async function disconnectDB() {
  await mongoose.disconnect();
}
