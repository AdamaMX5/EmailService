/**
 * Middleware: checks that req.user has the 'admin' role.
 * Must be used after jwtAuth.
 */
export function requireAdmin(req, res, next) {
  const roles = req.user?.roles || (req.user?.role ? [req.user.role] : []);

  if (!roles.includes('admin')) {
    return res.status(403).json({ error: 'Forbidden', message: 'Admin role required' });
  }

  next();
}
