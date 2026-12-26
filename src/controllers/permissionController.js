import { ALL_PERMISSIONS, impliedPermissionsFor } from '../constants/permissions.js';

export const getAllPermissions = (req, res) => {
  res.json({
    success: true,
    data: ALL_PERMISSIONS.map((permission) => ({
      ...permission,
      implies: impliedPermissionsFor(permission.value),
    })),
  });
};