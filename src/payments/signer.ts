/**
 * The signer: one interface, one implementation.
 *
 * `Signer.address()` and `Signer.signExactPayment(requirement) → SignedPayment`
 * are the whole contract. Nothing above this file ever sees key material, and
 * nothing outside this file signs anything.
 *
 * `FileKeySigner` reads a 32-byte hex key from a file at construction and keeps
 * it in a closure. That is deliberate: the key is never a field on the instance,
 * an argument to a public method, an environment variable or an argv element, so
 * there is no supported way to read it back out of the process. A separate
 * signer process can replace this class later without changing any caller.
 *
 * Honest limitation: a JavaScript string cannot be wiped, so the key stays in
 * process memory for the lifetime of the process. It is a dedicated, low-balance
 * hot wallet; that is the mitigation, not this paragraph.
 */

import { readFileSync, statSync } from "node:fs";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import type { ExactRequirement, SignedPayment } from "./types.ts";

export interface Signer {
  /** The address derived from the key. Safe to log. */
  address(): string;
  /** Build an x402 v2 `exact` EVM payload: EIP-3009 `transferWithAuthorization`. */
  signExactPayment(requirement: ExactRequirement): Promise<SignedPayment>;
}

export type KeyLoadResult =
  | { ok: true; key: `0x${string}` }
  | { ok: false; reason: string };

const KEY_HEX = /^(0x)?[0-9a-fA-F]{64}$/;

/**
 * Read and check the key file.
 *
 * Every failure is a refusal to start: missing, empty, unreadable, not a regular
 * file, wrong owner, group- or world-accessible, or not 32 bytes of hex. Nothing
 * in a failure message quotes the file's contents.
 */
export function loadKeyFile(path: string): KeyLoadResult {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return { ok: false, reason: `key file ${path} does not exist or cannot be read` };
  }
  if (!stat.isFile()) {
    return { ok: false, reason: `key file ${path} is not a regular file` };
  }
  const getuid = process.getuid;
  if (typeof getuid === "function" && stat.uid !== getuid.call(process)) {
    return {
      ok: false,
      reason: `key file ${path} is owned by uid ${stat.uid}, not by the running user (uid ${getuid.call(process)})`,
    };
  }
  if ((stat.mode & 0o077) !== 0) {
    return {
      ok: false,
      reason:
        `key file ${path} is accessible by group or others (mode ${(stat.mode & 0o777)
          .toString(8)
          .padStart(4, "0")}); it must be 0600, owned by the running user`,
    };
  }
  if (stat.size === 0) {
    return { ok: false, reason: `key file ${path} is empty` };
  }
  if (stat.size > 1024) {
    return { ok: false, reason: `key file ${path} is larger than a single 32-byte key` };
  }

  let text: string;
  try {
    text = readFileSync(path, "utf8").trim();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `key file ${path} could not be read: ${message}` };
  }
  if (text === "") {
    return { ok: false, reason: `key file ${path} is empty` };
  }
  if (!KEY_HEX.test(text)) {
    // Never echo the value: only the shape it failed.
    return {
      ok: false,
      reason:
        `key file ${path} does not hold a 32-byte hex key ` +
        `(expected 64 hex characters, optionally 0x-prefixed; got ${text.length} characters)`,
    };
  }

  const normalised = text.startsWith("0x") ? text : `0x${text}`;
  return { ok: true, key: normalised as `0x${string}` };
}

export class FileKeySigner implements Signer {
  readonly #address: string;
  readonly #scheme: ExactEvmScheme;

  private constructor(key: `0x${string}`) {
    const account = privateKeyToAccount(key);
    this.#address = account.address;
    // The x402 client scheme builds the EIP-3009 payload: the typed data, the
    // domain, the nonce and `validBefore`. It is the same package version the
    // reference server's facilitator verifies with.
    this.#scheme = new ExactEvmScheme({
      address: account.address,
      signTypedData: (message) => account.signTypedData(message as never),
    });
  }

  /** Read the key from a checked file. Throws with the reason when it is unusable. */
  static fromFile(path: string): FileKeySigner {
    const loaded = loadKeyFile(path);
    if (!loaded.ok) throw new Error(loaded.reason);
    return new FileKeySigner(loaded.key);
  }

  /** Test seam: a throwaway key, already in memory. */
  static fromKey(key: `0x${string}`): FileKeySigner {
    if (!KEY_HEX.test(key)) throw new Error("not a 32-byte hex key");
    return new FileKeySigner(key);
  }

  address(): string {
    return this.#address;
  }

  async signExactPayment(requirement: ExactRequirement): Promise<SignedPayment> {
    const partial = await this.#scheme.createPaymentPayload(2, requirement as never);
    const payload = partial.payload as SignedPayment["payload"];
    return {
      x402Version: 2,
      accepted: requirement,
      payload: {
        authorization: payload.authorization,
        signature: payload.signature,
      },
    };
  }
}
