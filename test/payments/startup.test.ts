import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, validateConfig } from "../../src/config.ts";
import { loadKeyFile } from "../../src/payments/signer.ts";
import { createPaymentRuntime } from "../../src/payments/runtime.ts";
import baseline from "../fixtures/baseline-0.2.0.json";
import { runScenarios } from "../scenarios.ts";
import {
  TEST_ADDRESS,
  TEST_KEY,
  TEST_KEY_NO_PREFIX,
  rawPaymentsConfig,
  tempDir,
  writeKeyFile,
} from "./helpers.ts";

describe("payments disabled", () => {
  test("no MDF_GATEWAY_CONFIG means payments off and no config-file access", () => {
    const loaded = loadConfig({});
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.config).toEqual({ enabled: false });
      expect(loaded.source).toBeNull();
    }
    const runtime = createPaymentRuntime({ enabled: false });
    expect(runtime.ok).toBe(true);
    if (runtime.ok) expect(runtime.runtime).toBeNull();
  });

  test("enabled: false is accepted without any of the payment fields", () => {
    const validated = validateConfig({ payments: { enabled: false } });
    expect(validated.ok).toBe(true);
    if (validated.ok) expect(validated.config).toEqual({ enabled: false });
  });

  test("output is byte-identical to 0.2.0 across the scenario set", async () => {
    const actual = await runScenarios();
    expect(Object.keys(actual).sort()).toEqual(Object.keys(baseline).sort());
    for (const [name, expected] of Object.entries(baseline)) {
      expect(`${name}\n${actual[name]}`).toBe(`${name}\n${expected}`);
    }
  });

});

describe("config refusals", () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["missing key_file", { key_file: undefined }, "key_file"],
    ["missing ledger_path", { ledger_path: undefined }, "ledger_path"],
    ["empty hosts", { hosts: [] }, "no allowed host"],
    ["host with an upper-case letter", { hosts: ["MDF-Demo.bitcryptic.com"] }, "lower-case hostname"],
    ["host with a scheme", { hosts: ["https://mdf-demo.bitcryptic.com"] }, "lower-case hostname"],
    ["empty networks", { networks: [] }, "no payment can be made"],
    ["an unknown network", { networks: ["eip155:1"] }, "not a network this build can pay"],
    ["mainnet without opt-in", { networks: ["eip155:8453"] }, "allow_mainnet"],
    ["missing per_request_cap", { per_request_cap: undefined }, "per_request_cap"],
    ["a zero cap", { per_request_cap: "0" }, "greater than zero"],
    ["a decimal cap", { per_request_cap: "0.01" }, "atomic integer"],
    ["missing budget", { budget: undefined }, "budget"],
    ["a budget without a limit", { budget: { period: "day" } }, "budget.limit"],
    ["a weekly budget", { budget: { period: "week", limit: "1000" } }, 'must be "day"'],
    ["a cap larger than the budget", { per_request_cap: "100000", budget: { limit: "1000" } }, "larger than"],
    ["an unknown payments key", { signer: "elsewhere" }, "unknown payments key"],
    ["a non-boolean enabled", { enabled: "yes" }, "must be true or false"],
    ["a negative recent-payment window", { recent_paid_window_s: -1 }, "between 0 and"],
    [
      "a recent-payment window past a day",
      { recent_paid_window_s: 86_401 },
      "between 0 and",
    ],
    [
      "a fractional recent-payment window",
      { recent_paid_window_s: 60.5 },
      "whole number of seconds",
    ],
    [
      "a recent-payment window that is a string",
      { recent_paid_window_s: "600" },
      "whole number of seconds",
    ],
  ];

  for (const [label, overrides, expected] of cases) {
    test(label, () => {
      const raw = rawPaymentsConfig();
      const payments = raw.payments as Record<string, unknown>;
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete payments[key];
        else payments[key] = value;
      }
      const validated = validateConfig(raw);
      expect(validated.ok).toBe(false);
      if (!validated.ok) expect(validated.errors.join("\n")).toContain(expected);
    });
  }

  test("an unknown top-level key", () => {
    const validated = validateConfig({ payments: { enabled: false }, budget: {} });
    expect(validated.ok).toBe(false);
    if (!validated.ok) expect(validated.errors.join(" ")).toContain("unknown top-level key");
  });

  test("the recent-payment window defaults to 600 s and accepts 0", () => {
    const fallback = validateConfig(rawPaymentsConfig());
    expect(fallback.ok).toBe(true);
    if (fallback.ok && fallback.config.enabled) {
      expect(fallback.config.recentPaidWindowS).toBe(600);
    }

    const off = validateConfig(rawPaymentsConfig({ raw: { recent_paid_window_s: 0 } }));
    expect(off.ok).toBe(true);
    if (off.ok && off.config.enabled) expect(off.config.recentPaidWindowS).toBe(0);

    const single = validateConfig(rawPaymentsConfig({ raw: { recent_paid_window_s: 1 } }));
    expect(single.ok).toBe(true);
    if (single.ok && single.config.enabled) expect(single.config.recentPaidWindowS).toBe(1);
  });

  test("a bad recent-payment window refuses to start, not just to validate", () => {
    for (const value of [-1, 86_401, 1.5]) {
      const dir = tempDir();
      writeKeyFileAt(join(dir, "signer.key"));
      const path = join(dir, "config.json");
      writeFileSync(
        path,
        JSON.stringify({
          payments: {
            enabled: true,
            key_file: "signer.key",
            ledger_path: "ledger.jsonl",
            hosts: ["mdf-demo.bitcryptic.com"],
            per_request_cap: "10000",
            budget: { period: "day", limit: "100000" },
            recent_paid_window_s: value,
          },
        }),
        "utf8"
      );
      const loaded = loadConfig({ MDF_GATEWAY_CONFIG: path });
      expect(loaded.ok).toBe(false);
      if (!loaded.ok) {
        expect(loaded.errors.join(" ")).toContain("payments.recent_paid_window_s");
      }
    }
  });

  test("MDF_GATEWAY_CONFIG holding a value instead of a path", () => {
    const loaded = loadConfig({ MDF_GATEWAY_CONFIG: '{"payments":{"enabled":false}}' });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.errors.join(" ")).toContain("must be a path");
  });

  test("MDF_GATEWAY_CONFIG naming a missing file", () => {
    const loaded = loadConfig({ MDF_GATEWAY_CONFIG: "/nonexistent/mdf-gateway.json" });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.errors.join(" ")).toContain("cannot read");
  });

  test("MDF_GATEWAY_CONFIG naming a file that is not JSON", () => {
    const path = join(tempDir(), "bad.json");
    writeFileSync(path, "{ nope", "utf8");
    const loaded = loadConfig({ MDF_GATEWAY_CONFIG: path });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.errors.join(" ")).toContain("is not valid JSON");
  });

  test("relative key and ledger paths resolve against the config file", () => {
    const dir = tempDir();
    writeKeyFileAt(join(dir, "signer.key"));
    const path = join(dir, "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        payments: {
          enabled: true,
          key_file: "signer.key",
          ledger_path: "ledger.jsonl",
          hosts: ["mdf-demo.bitcryptic.com"],
          per_request_cap: "10000",
          budget: { limit: "100000" },
        },
      }),
      "utf8"
    );
    const loaded = loadConfig({ MDF_GATEWAY_CONFIG: path });
    expect(loaded.ok).toBe(true);
    if (loaded.ok && loaded.config.enabled) {
      expect(loaded.config.keyFile).toBe(join(dir, "signer.key"));
      expect(loaded.config.ledgerPath).toBe(join(dir, "ledger.jsonl"));
      expect(loaded.config.mode).toBe("confirm");
      expect(loaded.config.networks).toEqual(["eip155:84532"]);
    }
  });
});

function writeKeyFileAt(path: string): void {
  writeFileSync(path, `${TEST_KEY}\n`, { mode: 0o600 });
}

describe("key file handling", () => {
  test("a 0600 file holding a hex key loads", () => {
    const path = writeKeyFile();
    const loaded = loadKeyFile(path);
    expect(loaded.ok).toBe(true);
  });

  test("a key without the 0x prefix loads", () => {
    const loaded = loadKeyFile(writeKeyFile(TEST_KEY_NO_PREFIX));
    expect(loaded.ok).toBe(true);
  });

  test("a stricter 0400 file loads", () => {
    const loaded = loadKeyFile(writeKeyFile(`${TEST_KEY}\n`, 0o400));
    expect(loaded.ok).toBe(true);
  });

  test("a group- or world-readable file is refused", () => {
    for (const mode of [0o644, 0o640, 0o604, 0o660]) {
      const loaded = loadKeyFile(writeKeyFile(`${TEST_KEY}\n`, mode));
      expect(loaded.ok).toBe(false);
      if (!loaded.ok) {
        expect(loaded.reason).toContain("accessible by group or others");
        expect(loaded.reason).not.toContain(TEST_KEY.slice(2));
      }
    }
  });

  test("a missing file is refused", () => {
    const loaded = loadKeyFile(join(tempDir(), "nope.key"));
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.reason).toContain("does not exist");
  });

  test("a directory is refused", () => {
    const dir = join(tempDir(), "adir");
    mkdirSync(dir);
    const loaded = loadKeyFile(dir);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.reason).toContain("not a regular file");
  });

  test("an empty file is refused", () => {
    const loaded = loadKeyFile(writeKeyFile(""));
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.reason).toContain("empty");
  });

  test("a whitespace-only file is refused", () => {
    const loaded = loadKeyFile(writeKeyFile("\n  \n"));
    expect(loaded.ok).toBe(false);
  });

  test("a malformed key is refused without echoing it", () => {
    for (const content of ["ab".repeat(31), "ab".repeat(33), "zz".repeat(32)]) {
      const loaded = loadKeyFile(writeKeyFile(content));
      expect(loaded.ok).toBe(false);
      if (!loaded.ok) {
        expect(loaded.reason).toContain("32-byte hex key");
        expect(loaded.reason).not.toContain(content);
      }
    }
  });

  test("the startup log carries the address and never the key", () => {
    const config = validateConfig(rawPaymentsConfig());
    expect(config.ok).toBe(true);
    if (!config.ok) return;
    const built = createPaymentRuntime(config.config);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const log = built.log.join("\n");
    expect(log).toContain(TEST_ADDRESS);
    expect(log).not.toContain(TEST_KEY.slice(2));
    expect(log).not.toContain(TEST_KEY);
  });

  test("the ledger is created mode 0600", () => {
    const config = validateConfig(rawPaymentsConfig());
    expect(config.ok).toBe(true);
    if (!config.ok) return;
    const built = createPaymentRuntime(config.config);
    expect(built.ok).toBe(true);
    if (!built.ok || !built.runtime) return;
    expect(statSync(built.runtime.ledger.path).mode & 0o777).toBe(0o600);
  });

  test("an existing world-readable ledger is tightened to 0600", () => {
    const raw = rawPaymentsConfig();
    const payments = raw.payments as Record<string, unknown>;
    writeFileSync(String(payments.ledger_path), "", { mode: 0o644 });
    const config = validateConfig(raw);
    expect(config.ok).toBe(true);
    if (!config.ok) return;
    const built = createPaymentRuntime(config.config);
    expect(built.ok).toBe(true);
    const mode = statSync(String(payments.ledger_path)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("the ledger records no key material", () => {
    const config = validateConfig(rawPaymentsConfig());
    if (!config.ok) throw new Error("config");
    const built = createPaymentRuntime(config.config);
    if (!built.ok || !built.runtime) throw new Error("runtime");
    const text = readFileSync(built.runtime.ledger.path, "utf8");
    expect(text).toBe("");
    expect(text).not.toContain(TEST_KEY.slice(2));
  });
});
