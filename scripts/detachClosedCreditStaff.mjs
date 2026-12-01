import 'dotenv/config';
import mongoose from 'mongoose';
import AuditLog from '../src/models/AuditLog.js';
import CreditTransaction from '../src/models/CreditTransaction.js';

// Run after deployment. By default this reports counts without changing the database.
const apply = process.argv.includes('--apply');
if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');

await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
try {
  let records = 0;
  const closures = AuditLog.find({
    action: 'auth.account_deleted',
    shopId: { $exists: true, $ne: null },
    'details.role': { $in: ['owner', 'staff'] },
  }).select('shopId userId details.role').lean().cursor();

  for await (const closure of closures) {
    const filter = {
      shop: closure.shopId,
      $or: [{ staff: { $exists: true } }, { staffName: { $exists: true } }],
    };
    if (closure.details.role === 'staff') {
      if (!closure.userId) continue;
      filter.staff = closure.userId;
    }
    if (apply) {
      const result = await CreditTransaction.updateMany(filter, { $unset: { staff: 1, staffName: 1 } });
      records += result.modifiedCount;
    } else {
      records += await CreditTransaction.countDocuments(filter);
    }
  }
  console.log(apply ? `Credit records updated: ${records}` : `Credit record matches (may overlap): ${records}`);
} finally {
  await mongoose.disconnect();
}
