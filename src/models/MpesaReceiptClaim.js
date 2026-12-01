import mongoose from 'mongoose';

const mpesaReceiptClaimSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  sale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale', required: true },
}, { timestamps: true });

export default mongoose.model('MpesaReceiptClaim', mpesaReceiptClaimSchema);
