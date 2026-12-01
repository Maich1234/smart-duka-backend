/** Pure check, exported for unit testing without a request object. */
export const AI_CONSENT_VERSION = 1;
export const hasAiEnabled = (shop) => shop?.aiEnabled === true && shop.aiConsentVersion === AI_CONSENT_VERSION;

/**
 * Gates a route behind Shop.aiEnabled — the owner's independent opt-in/out
 * for Gemini processing, separate from subscription tier. No DB call: protect
 * already populates req.user.shop (see middlewares/auth.js).
 */
export const requireAiEnabled = (req, res, next) => {
  if (!hasAiEnabled(req.user.shop)) {
    return res.status(403).json({ success: false, message: 'Enable DuQana AI from your Profile to use this feature.' });
  }
  next();
};
