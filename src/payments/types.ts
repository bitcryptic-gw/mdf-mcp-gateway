/** Types shared by the payment modules. No I/O here. */

/** The subset of an x402 v2 `PaymentRequirements` this build signs. */
export type ExactRequirement = {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
};

/** An x402 v2 `PaymentPayload` for the `exact` EVM scheme. */
export type SignedPayment = {
  x402Version: 2;
  /** The offer's resource, as x402 v2 clients carry it. */
  resource?: {
    url: string;
    mimeType?: string;
    serviceName?: string;
    description?: string;
  };
  accepted: ExactRequirement;
  payload: {
    authorization: {
      from: string;
      to: string;
      value: string;
      validAfter: string;
      validBefore: string;
      nonce: string;
    };
    signature: string;
  };
};

export type PaidResponseReceipt = {
  success: boolean;
  transaction?: string;
  network?: string;
  payer?: string;
};
