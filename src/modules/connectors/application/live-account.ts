export type AccessKeys = {
  apiKey: string;
  apiKeyId?: string;
  merchantAccount?: string;
  livePrefix?: string;
};
export type LiveAccount = AccessKeys & {
  storeId: string;
  successUrl: string;
  errorUrl: string;
  webhookSecret?: string;
};
