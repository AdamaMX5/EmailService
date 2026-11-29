/** Role name issued by the AuthService for administrators. */
export const ADMIN_ROLE = 'ADMIN';

/**
 * Middleware: checks that req.user has the ADMIN role (roles[] claim from the AuthService).
 * Must be used after jwtAuth.
 */
export function requireAdmin(req, res, next) {
  const roles = Array.isArray(req.user?.roles) ? req.user.roles : [];

  if (!roles.includes(ADMIN_ROLE)) {
    return res.status(403).json({ error: 'Forbidden', message: 'Admin role required' });
  }

  next();
}
