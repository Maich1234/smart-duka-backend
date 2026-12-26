/**
 * Preflight the unique M-Pesa identity indexes before a deployment.
 *
 * Default mode is read-only. Pass --apply only after reviewing the reported
 * duplicate groups; it creates the two additive unique indexes declared by
 * MpesaTransaction and never deletes or rewrites financial records.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import MpesaTransaction from '../src/models/MpesaTransaction.js';
import Sale from '../src/models/Sale.js';

const apply = process.argv.includes('--apply');
const confirmedApply = process.argv.includes('--confirm-index-apply');

async function duplicateGroups(field, normalize = false) {
  const value = normalize
    ? { $toUpper: { $trim: { input: { $ifNull: [`$${field}`, ''] } } } }
    : `$${field}`;
  return MpesaTransaction.aggregate([
    { $project: { shop: 1, value } },
    { $match: { value: { $nin: [null, ''] } } },
    { $group: { _id: { shop: '$shop', value: '$value' }, count: { $sum: 1 }, ids: { $push: '$_id' } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 100 },
  ]);
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  await mongoose.connect(process.env.MONGO_URI);
  const [receiptDuplicates, intentDuplicates, emptyReceipts, emptyIntents, successfulMissingIds, conflictingSales, multipleSales, amountMismatches] = await Promise.all([
    duplicateGroups('mpesaReceiptNumber', true),
    duplicateGroups('paymentIntentId', true),
    MpesaTransaction.countDocuments({ mpesaReceiptNumber: '' }),
    MpesaTransaction.countDocuments({ paymentIntentId: '' }),
    MpesaTransaction.find({ status: 'success', $or: [{ mpesaReceiptNumber: { $in: [null, ''] } }, { paymentIntentId: { $in: [null, ''] } }] }).select('_id shop saleId'),
    MpesaTransaction.aggregate([
      { $match: { saleId: { $ne: null } } },
      { $lookup: { from: 'sales', localField: 'saleId', foreignField: '_id', as: 'sale' } },
      { $unwind: { path: '$sale', preserveNullAndEmptyArrays: true } },
      { $match: { $or: [{ sale: { $exists: false } }, { $expr: { $ne: ['$shop', '$sale.shop'] } }] } },
      { $project: { _id: 1, saleId: 1, shop: 1, saleShop: '$sale.shop' } },
    ]),
    Sale.aggregate([
      { $match: { mpesaTransactionId: { $ne: null } } },
      { $group: { _id: '$mpesaTransactionId', count: { $sum: 1 }, ids: { $push: '$_id' } } },
      { $match: { count: { $gt: 1 } } },
    ]),
    MpesaTransaction.aggregate([
      { $match: { status: 'success', saleId: { $ne: null } } },
      { $lookup: { from: 'sales', localField: 'saleId', foreignField: '_id', as: 'sale' } },
      { $unwind: '$sale' },
      { $match: { $expr: { $ne: [{ $round: [{ $multiply: ['$amount', 100] }, 0] }, { $round: [{ $multiply: ['$sale.totalAmount', 100] }, 0] }] } } },
      { $project: { _id: 1, saleId: 1, amount: 1, saleAmount: '$sale.totalAmount' } },
    ]),
  ]);
  const report = { apply, receiptDuplicates, intentDuplicates, emptyReceipts, emptyIntents, successfulMissingIds, conflictingSales, multipleSales, amountMismatches };
  console.log(JSON.stringify(report, null, 2));
  if (receiptDuplicates.length || intentDuplicates.length || emptyReceipts || emptyIntents || successfulMissingIds.length || conflictingSales.length || multipleSales.length || amountMismatches.length) {
    console.error('Duplicate M-Pesa identity groups found. Resolve them with an approved financial procedure before applying indexes.');
    process.exitCode = 2;
    return;
  }
  if (apply && !confirmedApply) {
    throw new Error('Index application requires both --apply and --confirm-index-apply.');
  }
  if (apply) {
    await MpesaTransaction.collection.createIndex(
      { shop: 1, mpesaReceiptNumber: 1 },
      { unique: true, sparse: true, name: 'shop_1_mpesaReceiptNumber_1' },
    );
    await MpesaTransaction.collection.createIndex(
      { shop: 1, paymentIntentId: 1 },
      { unique: true, sparse: true, name: 'shop_1_paymentIntentId_1' },
    );
    console.log('M-Pesa identity indexes applied.');
  }
}

main()
  .catch((err) => {
    console.error('M-Pesa identity preflight failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
