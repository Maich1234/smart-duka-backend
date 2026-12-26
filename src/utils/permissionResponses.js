export const PERMISSION_DENIED_CODE = 'PERMISSION_DENIED';

/** Owners implicitly hold every permission; staff require the explicit grant. */
export const hasPermission = (user, permission) => (
  !!user && (user.role === 'owner' || !!user.permissions?.includes(permission))
);

/** 403 response shape that marks a genuine staff permission denial. */
export const permissionDenied = (res, message = 'Permission denied') => (
  res.status(403).json({ success: false, code: PERMISSION_DENIED_CODE, message })
);
