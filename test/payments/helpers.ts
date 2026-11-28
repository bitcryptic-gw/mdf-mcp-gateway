/**
 * Test scaffolding for the payment path.
 *
 * Everything here is throwaway: keys are generated in the test process and
 * written only inside the system temp directory, mode 0600, and the ledger lives
 * beside them. No real key is ever involved.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { validateConfig } from "../../src/config.ts";
import { createPaymentRuntime, type PaymentRuntime } from "../../src/payments/runtime.ts";
import { Ledger } from "../../src/payments/ledger.ts";
import type { FetchLike } from "../../src/http.ts";
import type { SignedPayment } from "../../src/payments/types.ts";

/**
 * A throwaway key, generated in this process and never written anywhere but a
 * temp directory. It is not a secret and is not meant to be: each test run gets
 * a fresh one, so no key material is ever committed.
 */
export const TEST_KEY = `0x${randomBytes(32).toString("hex")}` as `0x${string}`;
export const TEST_KEY_NO_PREFIX = TEST_KEY.slice(2);
export const TEST_ADDRESS = privateKeyToAccount(TEST_KEY).address;

export const DEMO = "https://mdf-demo.bitcryptic.com";
export const TESTNET_URL = `${DEMO}/testnet/intro`;
export const MAINNET_URL = `${DEMO}/premium/deep-dive`;
export const SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const DEMO_PAY_TO = "0xa7D911138322aF8823642beA2b174dFaC2725fB7";
export const OTHER_PAY_TO = "0x000000000000000000000000000000000000dEaD";
export const TX_HASH = `0x${"ab".repeat(32)}`;

const tempDirs: string[] = [];

export function cleanupTempDirs(): void {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mdf-gw-"));
  tempDirs.push(dir);
  return dir;
}

export function writeKeyFile(content = `${TEST_KEY}\n`, mode = 0o600): string {
  const path = join(tempDir(), "signer.key");
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

export type Clock = {
  now: () => number;
  advance: (ms: number) => void;
  set: (ms: number) => void;
};

export function fakeClock(startMs = Date.parse("2026-11-28T06:20:00Z")): Clock {
  let now = startMs;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
    set: (ms) => {
      now = ms;
    },
  };
}

export type TestRuntimeOptions = {
  mode?: "confirm" | "auto";
  hosts?: string[];
  networks?: string[];
  allowMainnet?: boolean;
  cap?: string;
  limit?: string;
  clock?: Clock;
  keyPath?: string;
  ledgerPath?: string;
  /** Extra raw config keys, merged over the defaults (for refusal tests). */
  raw?: Record<string, unknown>;
};

export type TestRuntime = {
  runtime: PaymentRuntime;
  clock: Clock;
  keyPath: string;
  ledgerPath: string;
  configPath: string;
};

export function rawPaymentsConfig(options: TestRuntimeOptions = {}): Record<string, unknown> {
  const dir = tempDir();
  const keyPath = options.keyPath ?? writeKeyFileAt(dir);
  const ledgerPath = options.ledgerPath ?? join(dir, "ledger.jsonl");
  return {
    payments: {
      enabled: true,
      mode: options.mode ?? "confirm",
      key_file: keyPath,
      ledger_path: ledgerPath,
      hosts: options.hosts ?? ["mdf-demo.bitcryptic.com"],
      networks: options.networks ?? ["eip155:84532"],
      ...(options.allowMainnet === undefined ? {} : { allow_mainnet: options.allowMainnet }),
      per_request_cap: options.cap ?? "100000",
      budget: { period: "day", limit: options.limit ?? "1000000" },
      ...(options.raw ?? {}),
    },
  };
}

function writeKeyFileAt(dir: string): string {
  const path = join(dir, "signer.key");
  writeFileSync(path, `${TEST_KEY}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/** A runtime assembled the way the process assembles it, with a fake clock. */
export function makeRuntime(options: TestRuntimeOptions = {}): TestRuntime {
  const clock = options.clock ?? fakeClock();
  const raw = rawPaymentsConfig(options);
  const payments = raw.payments as Record<string, unknown>;
  const validated = validateConfig(raw);
  if (!validated.ok) throw new Error(`test config is invalid: ${validated.errors.join("; ")}`);
  const built = createPaymentRuntime(validated.config, { now: clock.now });
  if (!built.ok) throw new Error(`test runtime refused: ${built.errors.join("; ")}`);
  if (!built.runtime) throw new Error("test runtime is disabled");
  return {
    runtime: built.runtime,
    clock,
    keyPath: String(payments.key_file),
    ledgerPath: String(payments.ledger_path),
    configPath: join(tempDir(), "config.json"),
  };
}

export function ledgerEntries(path: string): Array<Record<string, unknown>> {
  const text = readFileSync(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Write ledger lines by hand, for "already committed" and in-flight states. */
export function seedLedger(path: string, entries: Array<Record<string, unknown>>): void {
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n", {
    mode: 0o600,
  });
  chmodSync(path, 0o600);
}

export type RecordedCall = { url: string; init: RequestInit | undefined };

export function mockServer(routes: Record<string, (init?: RequestInit) => Response>): {
  calls: RecordedCall[];
  fetchImpl: FetchLike;
  urls: () => string[];
  callsTo: (url: string) => RecordedCall[];
  paymentHeaders: (url: string) => string[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) throw new Error(`unexpected request to ${url}`);
    return route(init);
  };
  return {
    calls,
    fetchImpl,
    urls: () => calls.map((call) => call.url),
    callsTo: (url) => calls.filter((call) => call.url === url),
    paymentHeaders: (url) =>
      calls
        .filter((call) => call.url === url)
        .map((call) => new Headers(call.init?.headers).get("payment-signature"))
        .filter((value): value is string => value !== null),
  };
}

export type OfferOverrides = {
  network?: string;
  asset?: string;
  amount?: string;
  payTo?: string;
  scheme?: string;
  maxTimeoutSeconds?: number;
  resourceUrl?: string;
  name?: string;
  version?: string;
  transferMethod?: string | null;
  expiresAt?: string;
};

/** A 402 body in the shape the live demo emits. */
export function offerBody(overrides: OfferOverrides = {}): Record<string, unknown> {
  const network = overrides.network ?? "eip155:84532";
  const asset =
    overrides.asset ?? (network === "eip155:8453" ? MAINNET_USDC : SEPOLIA_USDC);
  const extra: Record<string, unknown> = {
    assetTransferMethod:
      overrides.transferMethod === null ? undefined : overrides.transferMethod ?? "eip3009",
    name: overrides.name ?? (network === "eip155:8453" ? "USD Coin" : "USDC"),
    version: overrides.version ?? "2",
  };
  if (extra.assetTransferMethod === undefined) delete extra.assetTransferMethod;

  return {
    x402Version: 2,
    resource: {
      url: overrides.resourceUrl ?? TESTNET_URL,
      mimeType: "text/markdown",
      serviceName: "MDF Demo Site",
    },
    accepts: [
      {
        scheme: overrides.scheme ?? "exact",
        network,
        amount: overrides.amount ?? "1000",
        asset,
        payTo: overrides.payTo ?? DEMO_PAY_TO,
        maxTimeoutSeconds: overrides.maxTimeoutSeconds ?? 300,
        extra,
      },
    ],
    extensions: {
      mdf: {
        info: {
          version: "0.3.1",
          price_summary: "1000 (0.001 USDC) on eip155:84532",
          source_bytes: 2168,
          ...(overrides.expiresAt ? { expires_at: overrides.expiresAt } : {}),
        },
        schema: {},
      },
    },
    error: "payment_required",
  };
}

export function mdfJsonResponse(): Response {
  return new Response(JSON.stringify({ site: DEMO, mdf_version: "0.3.1" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

export function offerResponse(overrides: OfferOverrides = {}): Response {
  return new Response(JSON.stringify(offerBody(overrides)), {
    status: 402,
    headers: { "content-type": "application/json; charset=utf-8", "x-mdf-version": "1" },
  });
}

export function paidResponse(
  options: {
    txHash?: string | null;
    success?: boolean;
    network?: string;
    contentType?: string;
    body?: string;
  } = {}
): Response {
  const headers: Record<string, string> = {
    "content-type": options.contentType ?? "text/markdown; charset=utf-8",
    "x-mdf-version": "1",
    "x-mdf-source-bytes": "2168",
  };
  if (options.txHash !== null) {
    const receipt = {
      success: options.success ?? true,
      transaction: options.txHash ?? TX_HASH,
      network: options.network ?? "eip155:84532",
      payer: TEST_ADDRESS,
    };
    headers["payment-response"] = Buffer.from(JSON.stringify(receipt), "utf8").toString("base64");
  }
  return new Response(options.body ?? "# Paid content\n\nThis page cost 0.001 test USDC.\n", {
    status: 200,
    headers,
  });
}

export function decodeSignature(header: string): SignedPayment & Record<string, unknown> {
  return JSON.parse(Buffer.from(header, "base64").toString("utf8")) as SignedPayment &
    Record<string, unknown>;
}

export function extractToken(text: string): string {
  const match = /confirm_token: ([0-9a-f]{32})/.exec(text);
  if (!match) throw new Error(`no confirm_token in output:\n${text}`);
  return match[1];
}

/** Build a reusable ledger entry the way the gateway writes one. */
export function signedEntry(args: {
  attempt: string;
  ts: string;
  url: string;
  offerHash: string;
  payload: SignedPayment;
  amount?: string;
  network?: string;
  asset?: string;
  payTo?: string;
}): Record<string, unknown> {
  return {
    v: 1,
    attempt: args.attempt,
    ts: args.ts,
    url: args.url,
    host: new URL(args.url).hostname,
    network: args.network ?? "eip155:84532",
    asset: args.asset ?? SEPOLIA_USDC,
    amount: args.amount ?? "1000",
    payTo: args.payTo ?? DEMO_PAY_TO,
    offerHash: args.offerHash,
    status: "signed",
    payload: args.payload,
  };
}

export { Ledger };
