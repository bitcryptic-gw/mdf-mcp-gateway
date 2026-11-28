import { describe, expect, test } from "bun:test";
import { getAddress, verifyTypedData } from "viem";
import { mdfFetch } from "../../src/mdf-fetch.ts";
import { allText } from "../helpers.ts";
import {
  DEMO_PAY_TO,
  TEST_ADDRESS,
  TESTNET_URL,
  TX_HASH,
  decodeSignature,
  extractToken,
  ledgerEntries,
  makeRuntime,
  mdfJsonResponse,
  mockServer,
  offerResponse,
  paidResponse,
} from "./helpers.ts";

const authorizationTypes = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

describe("confirm mode on Base Sepolia", () => {
  test("the first call quotes and charges nothing", async () => {
    const { runtime } = makeRuntime();
    const server = mockServer({
      [`${TESTNET_URL.replace(/\/testnet\/intro$/, "")}/mdf.json`]: mdfJsonResponse,
      [TESTNET_URL]: () => offerResponse(),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: runtime }));

    expect(text).toContain("Payment required (HTTP 402)");
    expect(text).toContain("quote — exact on eip155:84532 [testnet]");
    expect(text).toContain("amount: 0.001 USDC (1000 atomic units, 6 decimals)");
    expect(text).toContain(`payTo: ${DEMO_PAY_TO}`);
    expect(text).toContain("Nothing has been paid yet");
    expect(extractToken(text)).toMatch(/^[0-9a-f]{32}$/);

    // Two requests: discovery, then the offer. Nothing carried a signature.
    expect(server.urls()).toEqual([
      "https://mdf-demo.bitcryptic.com/mdf.json",
      TESTNET_URL,
    ]);
    expect(server.paymentHeaders(TESTNET_URL)).toEqual([]);
    expect(ledgerEntries(runtime.ledger.path)).toEqual([]);
  });

  test("the confirming call signs, retries once, and returns content plus a receipt", async () => {
    const { runtime } = makeRuntime();
    const server = mockServer({
      "https://mdf-demo.bitcryptic.com/mdf.json": mdfJsonResponse,
      [TESTNET_URL]: (init) =>
        new Headers(init?.headers).get("payment-signature")
          ? paidResponse()
          : offerResponse(),
    });

    const quote = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: runtime })
    );
    const token = extractToken(quote);

    const paid = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: runtime, confirmToken: token })
    );

    expect(paid).toContain("# Paid content");
    expect(paid).toContain("MDF fetch summary");
    expect(paid).toContain("payment receipt: 0.001 USDC (1000 atomic units) on eip155:84532 [testnet]");
    expect(paid).toContain(`tx: ${TX_HASH}`);
    expect(paid).toContain("= settled");

    // The paid request carried exactly one signature, and it verifies against
    // the USDC Sepolia EIP-712 domain: name "USDC", version "2", chain 84532.
    const headers = server.paymentHeaders(TESTNET_URL);
    expect(headers.length).toBe(1);
    const payload = decodeSignature(headers[0]);
    expect(payload.x402Version).toBe(2);
    expect(payload.accepted.network).toBe("eip155:84532");
    expect(payload.accepted.amount).toBe("1000");
    expect(payload.accepted.payTo).toBe(DEMO_PAY_TO);
    expect(payload.resource?.url).toBe(TESTNET_URL);
    expect(payload.payload.authorization.from).toBe(TEST_ADDRESS);
    expect(payload.payload.authorization.value).toBe("1000");
    expect(payload.payload.authorization.validAfter).toBe("0");

    const verified = await verifyTypedData({
      address: TEST_ADDRESS as `0x${string}`,
      domain: {
        name: "USDC",
        version: "2",
        chainId: 84532,
        verifyingContract: getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e"),
      },
      types: authorizationTypes,
      primaryType: "TransferWithAuthorization",
      message: {
        from: getAddress(payload.payload.authorization.from),
        to: getAddress(payload.payload.authorization.to),
        value: BigInt(payload.payload.authorization.value),
        validAfter: BigInt(payload.payload.authorization.validAfter),
        validBefore: BigInt(payload.payload.authorization.validBefore),
        nonce: payload.payload.authorization.nonce as `0x${string}`,
      },
      signature: payload.payload.signature as `0x${string}`,
    });
    expect(verified).toBe(true);

    const entries = ledgerEntries(runtime.ledger.path);
    expect(entries.map((entry) => entry.status)).toEqual(["signed", "settled"]);
    expect(entries[0].offerHash).toBe(entries[1].offerHash);
    expect(entries[1].txHash).toBe(TX_HASH);
    expect(entries[0].payload).toBeDefined();
  });

  test("auto mode pays on one call, with no token step", async () => {
    const { runtime } = makeRuntime({ mode: "auto" });
    const server = mockServer({
      "https://mdf-demo.bitcryptic.com/mdf.json": mdfJsonResponse,
      [TESTNET_URL]: (init) =>
        new Headers(init?.headers).get("payment-signature") ? paidResponse() : offerResponse(),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: runtime }));

    expect(text).not.toContain("confirm_token");
    expect(text).toContain("payment receipt: 0.001 USDC");
    expect(text).toContain(`tx: ${TX_HASH}`);

    // Discovery, the first offer, the fresh offer, then the paid request.
    expect(server.urls()).toEqual([
      "https://mdf-demo.bitcryptic.com/mdf.json",
      TESTNET_URL,
      TESTNET_URL,
      TESTNET_URL,
    ]);
    expect(server.paymentHeaders(TESTNET_URL).length).toBe(1);
    expect(ledgerEntries(runtime.ledger.path).map((e) => e.status)).toEqual(["signed", "settled"]);
  });
});
