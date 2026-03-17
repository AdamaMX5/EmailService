/**
 * Middleware: verifies the X-Api-Key header.
 * Only microservices with a valid API key may access protected routes.
 */
export function apiKey(req, res, next) {
  const key = req.headers['x-api-key'];

  if (!key) {
    return res.status(401).json({ error: 'Unauthorized', message: 'X-Api-Key header required' });
  }

  if (key !== process.env.API_KEY) {
    return res.status(403).json({ error: 'Forbidden', message: 'Invalid API key' });
  }

  next();
}
