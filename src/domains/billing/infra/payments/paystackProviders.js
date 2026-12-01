import { getConfig, paystackRequest } from '../paystackService.js';
import { SUBSCRIPTION_PAGE_URL } from '../../domain/urls.js';

export const isPaystackProvider = (key) => ['bank', 'card', 'airtel'].includes(key);

function paystackProvider(key, label) {
  return {
    key,
    label,
    available: key !== 'bank',
    getConfig,
    async charge({ amount, currency, email, phoneNumber, reference, config }) {
      const data = await paystackRequest(key === 'card' ? '/transaction/initialize' : '/charge', config.secretKey, {
        amount: Math.round(amount * 100),
        currency,
        email,
        reference,
        ...(key === 'card'
          ? { channels: ['card'], callback_url: SUBSCRIPTION_PAGE_URL + '?payment=return' }
          : { mobile_money: { phone: phoneNumber, provider: 'atl' } }),
      });
      if (data.reference !== reference) throw new Error('Paystack returned a different payment reference.');
      if (key === 'airtel') {
        if (data.status === 'failed') {
          throw Object.assign(new Error('Airtel Money declined the payment request.'), { stkNotSent: true });
        }
        return { providerRef: reference };
      }
      const checkout = new URL(data.authorization_url);
      if (checkout.origin !== 'https://checkout.paystack.com' || checkout.username || checkout.password) {
        throw new Error('Paystack returned an unexpected checkout URL.');
      }
      return { providerRef: reference, checkoutUrl: checkout.toString() };
    },
    async queryStatus({ checkoutRequestId: reference }) {
      const { secretKey } = await this.getConfig();
      const data = await paystackRequest('/transaction/verify/' + encodeURIComponent(reference), secretKey);
      if (data.reference !== reference) throw new Error('Paystack returned a different payment reference.');
      return {
        success: data.status === 'success',
        resultCode: data.status,
        resultDesc: data.gateway_response,
        amountMinor: data.amount,
        currency: data.currency,
        receipt: data.reference,
        channel: data.channel,
      };
    },
  };
}

export const cardProvider = paystackProvider('card', 'Card');
export const airtelProvider = paystackProvider('airtel', 'Airtel Money');
export const legacyBankProvider = paystackProvider('bank', 'Paystack');
