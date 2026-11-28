/**
 * Gateway configuration, from the file named by `MDF_GATEWAY_CONFIG`.
 *
 * The variable holds a **path**, never a value: no key, budget or allowlist can
 * be set through the environment. The file is parsed strictly — unknown keys are
 * errors, not silently ignored — and a file that cannot be read, parsed or
 * validated refuses to start the process rather than falling back to a default.
 *
 * Two shapes are valid:
 *
 *   { "payments": { "enabled": false } }        — payments off (the default)
 *   { "payments": { "enabled": true, … } }      — payments on, every field required
 *
 * With no `MDF_GATEWAY_CONFIG` at all the gateway makes no config file access
 * and behaves exactly as 0.2.0 did.
 */

import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  DEFAULT_NETWORKS,
  assetTable,
  isMainnet,
  isSupportedNetwork,
} from "./payments/assets.ts";

export type PaymentMode = "confirm" | "auto";
export type BudgetPeriod = "day";

export type PaymentsConfig =
  | { enabled: false }
  | {
      enabled: true;
      mode: PaymentMode;
      /** Absolute path to the signer key file. */
      keyFile: string;
      /** Absolute path to the append-only JSONL ledger. */
      ledgerPath: string;
      /** Lower-case hostnames a payment may be made to. Never empty. */
      hosts: readonly string[];
      /** CAIP-2 networks enabled for payment. Never empty. */
      networks: readonly string[];
      /** Per-request cap, atomic units of the rail asset. */
      perRequestCap: bigint;
      /** Per-request cap exactly as configured, for display. */
      perRequestCapText: string;
      /** Budget per period, atomic units. */
      budgetLimit: bigint;
      budgetLimitText: string;
      budgetPeriod: BudgetPeriod;
      /**
       * How far back to look for a payment already made for the same URL and
       * offer. `0` turns the check off.
       */
      recentPaidWindowS: number;
    };

export type ConfigLoadResult =
  | { ok: true; config: PaymentsConfig; source: string | null }
  | { ok: false; errors: string[] };

const CONFIG_VAR = "MDF_GATEWAY_CONFIG";
const ATOMIC = /^(0|[1-9][0-9]*)$/;
const HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

/** The recent-payment window is ten minutes unless the config says otherwise. */
export const RECENT_PAID_WINDOW_DEFAULT_S = 600;
/** A day: long enough to be generous, short enough to stay a duplicate check. */
export const RECENT_PAID_WINDOW_MAX_S = 86_400;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unknownKeys(value: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

/** Relative paths in the config are relative to the config file, not the cwd. */
function resolvePath(value: string, configPath: string): string {
  return isAbsolute(value) ? value : resolve(dirname(configPath), value);
}

function atomicField(
  value: unknown,
  label: string,
  errors: string[]
): { bigint: bigint; text: string } | undefined {
  if (typeof value !== "string" || !ATOMIC.test(value)) {
    errors.push(
      `${label} must be a positive atomic integer string (no decimal point, sign or unit)`
    );
    return undefined;
  }
  const parsed = BigInt(value);
  if (parsed <= 0n) {
    errors.push(`${label} must be greater than zero`);
    return undefined;
  }
  return { bigint: parsed, text: value };
}

function paymentsOff(): PaymentsConfig {
  return { enabled: false };
}

/**
 * Validate an already-parsed config object. Exported so tests (and the README's
 * examples) can be checked without touching the filesystem.
 */
export function validateConfig(
  raw: unknown,
  configPath = "/dev/null"
): { ok: true; config: PaymentsConfig } | { ok: false; errors: string[] } {
  const errors: string[] = [];

  if (!isObject(raw)) {
    return { ok: false, errors: ["the config file must contain a JSON object"] };
  }
  const topUnknown = unknownKeys(raw, ["payments"]);
  if (topUnknown.length > 0) {
    errors.push(`unknown top-level key(s): ${topUnknown.join(", ")}`);
  }
  if (!("payments" in raw)) {
    errors.push('missing "payments" object');
    return { ok: false, errors };
  }

  const payments = raw.payments;
  if (!isObject(payments)) {
    errors.push('"payments" must be an object');
    return { ok: false, errors };
  }

  const allowed = [
    "enabled",
    "mode",
    "key_file",
    "ledger_path",
    "hosts",
    "networks",
    "allow_mainnet",
    "per_request_cap",
    "budget",
    "recent_paid_window_s",
  ];
  const paymentUnknown = unknownKeys(payments, allowed);
  if (paymentUnknown.length > 0) {
    errors.push(`unknown payments key(s): ${paymentUnknown.join(", ")}`);
  }

  if (payments.enabled === false) {
    // Payments off: nothing else is read, so a half-written file cannot stop a
    // process that is not going to pay anything.
    return errors.length > 0 ? { ok: false, errors } : { ok: true, config: paymentsOff() };
  }
  if (payments.enabled !== true) {
    errors.push('"payments.enabled" must be true or false');
    return { ok: false, errors };
  }

  // ---- mode ----
  let mode: PaymentMode = "confirm";
  if (payments.mode !== undefined) {
    if (payments.mode !== "confirm" && payments.mode !== "auto") {
      errors.push('"payments.mode" must be "confirm" or "auto"');
    } else {
      mode = payments.mode;
    }
  }

  // ---- key file ----
  let keyFile = "";
  if (typeof payments.key_file !== "string" || payments.key_file.trim() === "") {
    errors.push('"payments.key_file" must be a path to the signer key file');
  } else {
    keyFile = resolvePath(payments.key_file.trim(), configPath);
  }

  // ---- ledger ----
  let ledgerPath = "";
  if (typeof payments.ledger_path !== "string" || payments.ledger_path.trim() === "") {
    errors.push('"payments.ledger_path" must be a path to the ledger file');
  } else {
    ledgerPath = resolvePath(payments.ledger_path.trim(), configPath);
  }

  // ---- hosts ----
  const hosts: string[] = [];
  if (!Array.isArray(payments.hosts)) {
    errors.push('"payments.hosts" must be a non-empty array of hostnames');
  } else if (payments.hosts.length === 0) {
    errors.push('"payments.hosts" is empty: with no allowed host, no payment can ever be made');
  } else {
    for (const value of payments.hosts) {
      if (typeof value !== "string" || !HOST.test(value) || value !== value.toLowerCase()) {
        errors.push(
          `"payments.hosts" entry ${JSON.stringify(value)} is not a lower-case hostname ` +
            "(no scheme, port, path or wildcard)"
        );
        continue;
      }
      hosts.push(value);
    }
    if (new Set(hosts).size !== hosts.length) {
      errors.push('"payments.hosts" contains a duplicate entry');
    }
  }

  // ---- networks ----
  const networks: string[] = [];
  let allowMainnet = false;
  if (payments.allow_mainnet !== undefined) {
    if (typeof payments.allow_mainnet !== "boolean") {
      errors.push('"payments.allow_mainnet" must be true or false');
    } else {
      allowMainnet = payments.allow_mainnet;
    }
  }
  if (payments.networks === undefined) {
    networks.push(...DEFAULT_NETWORKS);
  } else if (!Array.isArray(payments.networks)) {
    errors.push('"payments.networks" must be an array of CAIP-2 network ids');
  } else if (payments.networks.length === 0) {
    errors.push('"payments.networks" is empty: with no enabled network, no payment can be made');
  } else {
    for (const value of payments.networks) {
      if (typeof value !== "string" || !isSupportedNetwork(value)) {
        errors.push(
          `"payments.networks" entry ${JSON.stringify(value)} is not a network this build ` +
            `can pay (supported: ${assetTable().map((e) => e.network).join(", ")})`
        );
        continue;
      }
      networks.push(value);
    }
    if (new Set(networks).size !== networks.length) {
      errors.push('"payments.networks" contains a duplicate entry');
    }
  }
  if (networks.some(isMainnet) && !allowMainnet) {
    errors.push(
      "a mainnet network is enabled without \"payments.allow_mainnet\": true — mainnet " +
        "payments are off unless they are opted into explicitly"
    );
  }

  // ---- caps ----
  const cap = atomicField(payments.per_request_cap, '"payments.per_request_cap"', errors);

  // ---- budget ----
  let budget: { bigint: bigint; text: string } | undefined;
  let budgetPeriod: BudgetPeriod = "day";
  if (!isObject(payments.budget)) {
    errors.push('"payments.budget" must be an object with a "limit"');
  } else {
    const budgetUnknown = unknownKeys(payments.budget, ["period", "limit"]);
    if (budgetUnknown.length > 0) {
      errors.push(`unknown payments.budget key(s): ${budgetUnknown.join(", ")}`);
    }
    if (payments.budget.period !== undefined && payments.budget.period !== "day") {
      errors.push('"payments.budget.period" must be "day" (the only period this build implements)');
    }
    budget = atomicField(payments.budget.limit, '"payments.budget.limit"', errors);
  }
  if (cap && budget && cap.bigint > budget.bigint) {
    errors.push(
      '"payments.per_request_cap" is larger than "payments.budget.limit": the cap could ' +
        "never be reached, which is almost certainly a mistake in atomic units"
    );
  }

  // ---- recent-payment window ----
  let recentPaidWindowS = RECENT_PAID_WINDOW_DEFAULT_S;
  if (payments.recent_paid_window_s !== undefined) {
    const value = payments.recent_paid_window_s;
    if (typeof value !== "number" || !Number.isInteger(value)) {
      errors.push(
        '"payments.recent_paid_window_s" must be a whole number of seconds ' +
          `(0 turns the check off, the default is ${RECENT_PAID_WINDOW_DEFAULT_S})`
      );
    } else if (value < 0 || value > RECENT_PAID_WINDOW_MAX_S) {
      errors.push(
        '"payments.recent_paid_window_s" must be between 0 and ' +
          `${RECENT_PAID_WINDOW_MAX_S} seconds`
      );
    } else {
      recentPaidWindowS = value;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  if (!cap || !budget) {
    return { ok: false, errors: ["caps or budget could not be read"] };
  }

  return {
    ok: true,
    config: {
      enabled: true,
      mode,
      keyFile,
      ledgerPath,
      hosts,
      networks,
      perRequestCap: cap.bigint,
      perRequestCapText: cap.text,
      budgetLimit: budget.bigint,
      budgetLimitText: budget.text,
      budgetPeriod,
      recentPaidWindowS,
    },
  };
}

/**
 * Read and validate the config named by the environment. No variable means
 * payments off; a variable naming a file that will not load is a refusal, not a
 * fallback.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8")
): ConfigLoadResult {
  const raw = env[CONFIG_VAR];
  if (raw === undefined || raw.trim() === "") {
    return { ok: true, config: paymentsOff(), source: null };
  }
  const path = raw.trim();
  if (!path.includes("/") && !path.includes("\\") && !path.endsWith(".json")) {
    // A path, not a value: refuse something that looks like inline JSON or a
    // key rather than trying to interpret it.
    return {
      ok: false,
      errors: [`${CONFIG_VAR} must be a path to a JSON config file, not a value`],
    };
  }

  let text: string;
  try {
    text = readFile(path);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, errors: [`cannot read ${CONFIG_VAR} file ${path}: ${message}`] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, errors: [`${path} is not valid JSON: ${message}`] };
  }

  const validated = validateConfig(parsed, path);
  if (!validated.ok) return { ok: false, errors: validated.errors.map((e) => `${path}: ${e}`) };
  return { ok: true, config: validated.config, source: path };
}

export { CONFIG_VAR };
