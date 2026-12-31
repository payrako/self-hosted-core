// Opaque identifiers are accepted only as individual path components.
// A live prefix is one Adyen-assigned DNS label fragment, never a URL.
export const stripeSession = /^cs_live_[A-Za-z0-9]{8,240}$/;
export const stripeAccount = /^acct_[A-Za-z0-9]{6,80}$/;
export const stripeKey = /^(?:sk|rk)_live_[A-Za-z0-9]{16,240}$/;
export const adyenLink = /^PL[A-Za-z0-9_-]{8,100}$/;
export const adyenMerchant = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,79}$/;
export const adyenPrefix = /^[0-9a-fA-F]{16}-[a-zA-Z0-9][a-zA-Z0-9-]{0,30}$/;
export const adyenKey =
  /^(?!(?:(?:sk|pk|rk)_(?:live|test)|usr|prk|test|whsec)_)[!-~]{24,512}$/i;
