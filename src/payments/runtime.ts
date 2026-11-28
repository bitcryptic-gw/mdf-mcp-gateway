/**
 * Assembling the payment runtime at startup — and refusing to start when the
 * configuration says payments are on but something needed to pay safely is
 * missing or wrong.
 *
 * Every failure is collected and reported together, then the process exits. A
 * gateway that cannot verify its key file, its ledger or its limits does not
 * come up in a degraded "pay nothing" mode: it does not come up.
 */

import type { PaymentsConfig } from "../config.ts";
import { FileKeySigner, type Signer } from "./signer.ts";
import { Ledger, LedgerError } from "./ledger.ts";
import { ConfirmTokens } from "./tokens.ts";

export type EnabledPayments = Extract<PaymentsConfig, { enabled: true }>;

export type PaymentRuntime = {
  config: EnabledPayments;
  signer: Signer;
  ledger: Ledger;
  tokens: ConfirmTokens;
  now: () => number;
};

export type RuntimeResult =
  | { ok: true; runtime: PaymentRuntime | null; log: string[] }
  | { ok: false; errors: string[] };

export type RuntimeOptions = {
  now?: () => number;
  /** Test seam: replaces the key-file signer. */
  signer?: Signer;
};

export function createPaymentRuntime(
  config: PaymentsConfig,
  options: RuntimeOptions = {}
): RuntimeResult {
  if (!config.enabled) return { ok: true, runtime: null, log: [] };

  const now = options.now ?? Date.now;
  const errors: string[] = [];

  let signer = options.signer;
  if (!signer) {
    try {
      signer = FileKeySigner.fromFile(config.keyFile);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger(config.ledgerPath, now);
  } catch (err) {
    errors.push(
      err instanceof LedgerError ? err.message : `ledger could not be opened: ${String(err)}`
    );
  }

  if (errors.length > 0 || !signer || !ledger) {
    return { ok: false, errors: errors.length > 0 ? errors : ["payment runtime is incomplete"] };
  }

  return {
    ok: true,
    runtime: {
      config,
      signer,
      ledger,
      tokens: new ConfirmTokens(now),
      now,
    },
    // Only the derived address is ever logged — never the key, its path contents
    // or anything derived from it other than this address.
    log: [
      `payments: enabled (mode ${config.mode})` +
        `; signer ${signer.address()}` +
        `; networks ${config.networks.join(", ")}` +
        `; hosts ${config.hosts.join(", ")}` +
        `; ledger ${config.ledgerPath}`,
    ],
  };
}
