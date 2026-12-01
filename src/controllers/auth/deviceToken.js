import DevicePushToken from '../../models/DevicePushToken.js';

export const registerDeviceToken = async (req, res) => {
  const { token } = req.body;
  if (typeof token !== 'string' || !token.trim() || token.length > 4096) {
    return res.status(400).json({ success: false, message: 'token is required' });
  }
  await DevicePushToken.updateOne(
    { _id: token },
    { $set: { user: req.user._id, sessionId: req.authSessionId } },
    { upsert: true },
  );
  res.json({ success: true, message: 'Device registered for notifications' });
};

export const unregisterDeviceToken = async (req, res) => {
  const { token } = req.body;
  if (!token || typeof token !== 'string') {
    return res.status(400).json({ success: false, message: 'token is required' });
  }
  await DevicePushToken.deleteOne({ _id: token, user: req.user._id, sessionId: req.authSessionId });
  res.json({ success: true, message: 'Device unregistered' });
};
