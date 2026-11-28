/**
 * The EIP-712 domain, checked against the reference server's own values.
 *
 * The reference server (`bitcryptic-gw/mdf-reference-server`,
 * `src/config/assets.ts`) verifies with these exact domains. They are vendored
 * there from x402-foundation/x402 `defaultAssets.ts` at commit 513dd66 — the
 * same upstream the `@x402/evm` client we sign with comes from. The point of
 * this file is that the values are asserted, not remembered: a wrong `name`
 * changes the domain separator and every payment fails on-chain.
 */

import { describe, expect, test } from "bun:test";
import { getAddress, verifyTypedData } from "viem";
import { FileKeySigner } from "../../src/payments/signer.ts";
import { assetFor } from "../../src/payments/assets.ts";
import { checkOffer } from "../../src/payments/policy.ts";
import type { OfferDocument } from "../../src/offer.ts";
import { TEST_ADDRESS, TEST_KEY, makeRuntime, offerBody } from "./helpers.ts";

const types = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

describe("USDC EIP-712 domains", () => {
  test("the table matches the reference server's asset table exactly", () => {
    // base mainnet: name "USD Coin"; base sepolia: name "USDC". Both version "2",
    // both 6 decimals, both EIP-55 checksummed contract addresses.
    const mainnet = assetFor("eip155:8453");
    expect(mainnet).toEqual({
      network: "eip155:8453",
      chainId: 8453,
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      name: "USD Coin",
      version: "2",
      decimals: 6,
      symbol: "USDC",
      testnet: false,
    });
    const sepolia = assetFor("eip155:84532");
    expect(sepolia).toEqual({
      network: "eip155:84532",
      chainId: 84532,
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
      testnet: true,
    });
  });

  for (const network of ["eip155:84532", "eip155:8453"] as const) {
    test(`a signature for ${network} verifies against the reference domain`, async () => {
      const entry = assetFor(network);
      if (!entry) throw new Error("missing asset");

      const signer = FileKeySigner.fromKey(TEST_KEY);
      const payload = await signer.signExactPayment({
        scheme: "exact",
        network,
        amount: "1000",
        asset: entry.asset,
        payTo: "0xa7D911138322aF8823642beA2b174dFaC2725fB7",
        maxTimeoutSeconds: 300,
        extra: { assetTransferMethod: "eip3009", name: entry.name, version: entry.version },
      });

      const authorization = payload.payload.authorization;
      expect(authorization.from).toBe(TEST_ADDRESS);
      expect(authorization.value).toBe("1000");
      expect(authorization.validAfter).toBe("0");

      const verified = await verifyTypedData({
        address: TEST_ADDRESS as `0x${string}`,
        domain: {
          name: entry.name,
          version: entry.version,
          chainId: entry.chainId,
          verifyingContract: getAddress(entry.asset),
        },
        types,
        primaryType: "TransferWithAuthorization",
        message: {
          from: getAddress(authorization.from),
          to: getAddress(authorization.to),
          value: BigInt(authorization.value),
          validAfter: BigInt(authorization.validAfter),
          validBefore: BigInt(authorization.validBefore),
          nonce: authorization.nonce as `0x${string}`,
        },
        signature: payload.payload.signature as `0x${string}`,
      });
      expect(verified).toBe(true);
    });
  }

  test("the signature is bound to the right chain: a Sepolia signature does not verify on mainnet", async () => {
    const signer = FileKeySigner.fromKey(TEST_KEY);
    const sepolia = assetFor("eip155:84532");
    if (!sepolia) throw new Error("missing");
    const payload = await signer.signExactPayment({
      scheme: "exact",
      network: "eip155:84532",
      amount: "1000",
      asset: sepolia.asset,
      payTo: "0xa7D911138322aF8823642beA2b174dFaC2725fB7",
      maxTimeoutSeconds: 300,
      extra: { assetTransferMethod: "eip3009", name: sepolia.name, version: sepolia.version },
    });
    const authorization = payload.payload.authorization;

    const verified = await verifyTypedData({
      address: TEST_ADDRESS as `0x${string}`,
      domain: {
        name: "USD Coin",
        version: "2",
        chainId: 8453,
        verifyingContract: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
      },
      types,
      primaryType: "TransferWithAuthorization",
      message: {
        from: getAddress(authorization.from),
        to: getAddress(authorization.to),
        value: BigInt(authorization.value),
        validAfter: 0n,
        validBefore: BigInt(authorization.validBefore),
        nonce: authorization.nonce as `0x${string}`,
      },
      signature: payload.payload.signature as `0x${string}`,
    });
    expect(verified).toBe(false);
  });

  test("an offer that omits the domain is signed with the local table's values", () => {
    const { runtime } = makeRuntime();
    const body = offerBody();
    const accepts = body.accepts as Array<Record<string, unknown>>;
    delete accepts[0].extra;

    const policy = checkOffer({
      url: "https://mdf-demo.bitcryptic.com/testnet/intro",
      offer: body as OfferDocument,
      config: runtime.config,
      usedBudget: 0n,
    });
    expect(policy.ok).toBe(true);
    if (policy.ok) {
      expect(policy.requirement.extra).toEqual({
        assetTransferMethod: "eip3009",
        name: "USDC",
        version: "2",
      });
      expect(policy.requirement.asset).toBe("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
    }
  });
});
