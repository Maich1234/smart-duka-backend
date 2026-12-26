import express from 'express';
import {
  listNotifications,
  getUnreadCount,
  getNotificationById,
  markNotificationRead,
  markAllNotificationsRead,
  getNotificationCatalogue,
  getOwnerNotificationSettingsHandler,
  updateOwnerNotificationSettingsHandler,
  getPersonalNotificationPreferencesHandler,
  updatePersonalNotificationPreferencesHandler,
} from '../../controllers/notificationController.js';
import { protect, staffOrOwner, ownerOnly } from '../../middlewares/auth.js';
import validate from '../../middlewares/validate.js';
import {
  notificationSettingsUpdateSchema,
  personalNotificationPreferencesSchema,
} from '../../validations/notificationValidation.js';

const router = express.Router();

router.use(protect);
router.get('/', staffOrOwner, listNotifications);
router.get('/unread-count', staffOrOwner, getUnreadCount);
router.get('/catalogue', staffOrOwner, getNotificationCatalogue);
router.get('/settings', ownerOnly, getOwnerNotificationSettingsHandler);
router.put('/settings', ownerOnly, validate(notificationSettingsUpdateSchema), updateOwnerNotificationSettingsHandler);
router.get('/personal', staffOrOwner, getPersonalNotificationPreferencesHandler);
router.put('/personal', staffOrOwner, validate(personalNotificationPreferencesSchema), updatePersonalNotificationPreferencesHandler);
router.patch('/read-all', staffOrOwner, markAllNotificationsRead);
router.get('/:id', staffOrOwner, getNotificationById);
router.patch('/:id/read', staffOrOwner, markNotificationRead);

export default router;
