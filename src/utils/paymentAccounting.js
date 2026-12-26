/**
 * An explicitly unverified M-Pesa receipt is a sale record, not proof that
 * money reached the business. Legacy sales without this field are excluded
 * until their provider evidence is independently reconciled.
 */
export const confirmedPaymentMatch = {
  $or: [
    { paymentMethod: { $ne: 'mpesa' } },
    { paymentMethod: 'mpesa', mpesaVerificationStatus: 'verified' },
  ],
};

export const isConfirmedPayment = (sale) =>
  sale.paymentMethod !== 'mpesa'
  || sale.mpesaVerificationStatus === 'verified';
