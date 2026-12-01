import express from 'express';
import { getShopConfig, updateShopConfig, updateAiConsent, uploadShopLogo, getShopReferrals, getMyReferralData } from '../../controllers/shopController.js';
import { protect, ownerOnly, staffOrOwner } from '../../middlewares/auth.js';
import validate from '../../middlewares/validate.js';
import { updateAiConsentSchema, updateShopConfigSchema } from '../../validations/shopValidation.js';
import uploadLogo from '../../middlewares/upload.js';

const router = express.Router();

router.use(protect);
router.get('/', getShopConfig);
router.put('/', ownerOnly, (req, res, next) => {
  if (req.body && (Object.hasOwn(req.body, 'aiEnabled') || Object.hasOwn(req.body, 'aiConsentVersion'))) {
    return res.status(409).json({ success: false, message: 'Change AI consent from the latest version of Duqana.' });
  }
  next();
}, validate(updateShopConfigSchema), updateShopConfig);
router.put('/ai-consent', ownerOnly, validate(updateAiConsentSchema), updateAiConsent);
router.post('/logo', ownerOnly, uploadLogo, uploadShopLogo);
router.get('/referrals', ownerOnly, getShopReferrals);
router.get('/referrals/me', staffOrOwner, getMyReferralData);

export default router;