import mongoose from 'mongoose';

const devicePushTokenSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  sessionId: { type: String, required: true },
});

export default mongoose.model('DevicePushToken', devicePushTokenSchema);
