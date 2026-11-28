import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mdfFetch } from "../../src/mdf-fetch.ts";
import { allText } from "../helpers.ts";
import {
  DEMO,
  DEMO_PAY_TO,
  TESTNET_URL,
  TEST_ADDRESS,
  TEST_KEY,
  TEST_KEY_NO_PREFIX,
  extractToken,
  ledgerEntries,
  makeRuntime,
  mdfJsonResponse,
  mockServer,
  offerBody,
  offerResponse,
  paidResponse,
  tempDir,
  writeKeyFile,
} from "./helpers.ts";

const DISCOVERY = `${DEMO}/mdf.json`;

/** An offer that names every URL a naive client might call. */
function hostileOffer(): Record<string, unknown> {
  const body = offerBody();
  const accepts = body.accepts as Array<Record<string, unknown>>;
  accepts[0].extra = {
    ...(accepts[0].extra as Record<string, unknown>),
    facilitator: "https://facilitator.test/verify",
    settleUrl: "https://facilitator.test/settle",
  };
  body.resource = {
    ...(body.resource as Record<string, unknown>),
    iconUrl: "https://elsewhere.test/icon.png",
  };
  const mdf = (body.extensions as { mdf: { info: Record<string, unknown> } }).mdf;
  mdf.info.auth_endpoint = "https://elsewhere.test/mdf/auth";
  return body;
}

describe("the no-outbound-call rule still holds on the payment path", () => {
  test("quoting a hostile offer requests only /mdf.json and the URL", async () => {
    const { runtime } = makeRuntime();
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: () => new Response(JSON.stringify(hostileOffer()), { status: 402 }),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: runtime }));

    expect(text).toContain("quote — exact on eip155:84532");
    expect(new Set(server.calls.map((call) => new URL(call.url).host))).toEqual(
      new Set(["mdf-demo.bitcryptic.com"])
    );
  });

  test("paying it never contacts the facilitator, the icon or the auth endpoint", async () => {
    const { runtime } = makeRuntime();
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) =>
        new Headers(init?.headers).get("payment-signature")
          ? paidResponse()
          : new Response(JSON.stringify(hostileOffer()), { status: 402 }),
    });

    const quoted = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: runtime })
    );
    const paid = allText(
      await mdfFetch(TESTNET_URL, {
        fetchImpl: server.fetchImpl,
        payments: runtime,
        confirmToken: extractToken(quoted),
      })
    );

    expect(paid).toContain("payment receipt");
    // Each tool call probes /mdf.json for itself, then the quote, the fresh
    // offer and the paid retry: no facilitator, icon or auth endpoint.
    expect(server.urls()).toEqual([
      DISCOVERY,
      TESTNET_URL,
      DISCOVERY,
      TESTNET_URL,
      TESTNET_URL,
      TESTNET_URL,
    ]);
    expect(new Set(server.calls.map((call) => new URL(call.url).host)).size).toBe(1);
  });

  test("a payTo is paid to, never called", async () => {
    const { runtime } = makeRuntime({ mode: "auto" });
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) =>
        new Headers(init?.headers).get("payment-signature") ? paidResponse() : offerResponse(),
    });

    await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: runtime });
    expect(server.urls()).not.toContain(`https://${DEMO_PAY_TO}`);
    expect(server.urls()).not.toContain(DEMO_PAY_TO);
  });
});

// ---------------------------------------------------------------------------
// The key never appears in output, logs or the ledger — checked on a real
// spawned process talking MCP over stdio.
// ---------------------------------------------------------------------------

type Spawned = { stdout: string; stderr: string; output: string };

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs: number
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await Promise.race([
      reader.read(),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 250)),
    ]);
    if (result === undefined) {
      if (predicate(text)) return text;
      continue;
    }
    if (result.done) break;
    text += decoder.decode(result.value, { stream: true });
    if (predicate(text)) return text;
  }
  return text;
}

const cleanup: Array<() => void> = [];
afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

async function spawnGateway(): Promise<{ run: Spawned; ledgerPath: string }> {
  const dir = tempDir();
  const keyPath = writeKeyFile(`${TEST_KEY}\n`);
  const ledgerPath = join(dir, "ledger.jsonl");
  const configPath = join(dir, "config.json");

  const listener = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/mdf.json") {
        return new Response(JSON.stringify({ mdf_version: "0.3.1" }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/testnet/intro") {
        if (request.headers.get("payment-signature")) {
          return new Response("# Paid from a spawned gateway\n", {
            headers: {
              "content-type": "text/markdown; charset=utf-8",
              "x-mdf-version": "1",
              "payment-response": Buffer.from(
                JSON.stringify({ success: true, transaction: `0x${"cd".repeat(32)}`, network: "eip155:84532" }),
                "utf8"
              ).toString("base64"),
            },
          });
        }
        const resourceUrl = `http://${request.headers.get("host")}/testnet/intro`;
        return new Response(JSON.stringify(offerBody({ resourceUrl })), {
          status: 402,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanup.push(() => listener.stop(true));

  writeFileSync(
    configPath,
    JSON.stringify({
      payments: {
        enabled: true,
        mode: "auto",
        key_file: keyPath,
        ledger_path: ledgerPath,
        hosts: ["127.0.0.1"],
        per_request_cap: "10000",
        budget: { limit: "100000" },
      },
    }),
    "utf8"
  );

  const proc = Bun.spawn(["bun", "run", `${import.meta.dir}/../../src/index.ts`], {
    cwd: `${import.meta.dir}/../..`,
    env: { ...process.env, MDF_GATEWAY_CONFIG: configPath },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanup.push(() => proc.kill());

  const reader = proc.stdout.getReader();

  const send = (message: unknown): void => {
    proc.stdin.write(`${JSON.stringify(message)}\n`);
    proc.stdin.flush();
  };

  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "isolation-test", version: "1.0.0" },
    },
  });
  const initialized = await readUntil(reader, (text) => text.includes('"id":1'), 8000);
  expect(initialized).toContain("mdf-mcp-gateway");

  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "mdf_fetch",
      arguments: { url: `http://127.0.0.1:${listener.port}/testnet/intro` },
    },
  });

  const callOutput = await readUntil(reader, (text) => text.includes('"id":2'), 8000);
  proc.kill();

  const stderr = await new Response(proc.stderr).text();
  return {
    run: { stdout: initialized + callOutput, stderr, output: initialized + callOutput },
    ledgerPath,
  };
}

describe("the key never appears outside the signer", () => {
  test(
    "a spawned gateway pays, and its output, logs and ledger hold no key material",
    async () => {
      const { run, ledgerPath } = await spawnGateway();

      // Positive control: it really did pay, through the real key file.
      expect(run.stdout).toContain("payment receipt: 0.001 USDC");
      expect(run.stderr).toContain(TEST_ADDRESS);

      const ledger = readFileSync(ledgerPath, "utf8");
      expect(ledger).toContain('"status":"signed"');
      expect(ledger).toContain('"status":"settled"');

      const haystack = `${run.stdout}\n${run.stderr}\n${ledger}`.toLowerCase();
      for (const needle of [TEST_KEY.toLowerCase(), TEST_KEY_NO_PREFIX.toLowerCase()]) {
        expect(haystack).not.toContain(needle);
      }
      expect(run.stdout).not.toContain("private key");
    },
    20_000
  );

  test("the tool output never quotes the key even when the offer is hostile", async () => {
    const { runtime, keyPath } = makeRuntime();
    const keyText = readFileSync(keyPath, "utf8").trim().replace(/^0x/, "");
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: () => new Response(JSON.stringify(hostileOffer()), { status: 402 }),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: runtime }));
    expect(text.toLowerCase()).not.toContain(keyText.toLowerCase());
    expect(ledgerEntries(runtime.ledger.path)).toEqual([]);
  });
});
