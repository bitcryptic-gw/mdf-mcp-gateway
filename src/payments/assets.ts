/**
 * The assets this build will pay, per network.
 *
 * This is an allowlist, not a lookup of what an offer claims. A 402 can name any
 * contract address it likes; the client pays only the exact USDC contract below,
 * and signs only the EIP-712 domain the table gives for it.
 *
 * Values are copied from the reference server's own verification table —
 * `bitcryptic-gw/mdf-reference-server`, `src/config/assets.ts`, which vendors
 * them from x402-foundation/x402 (`typescript/packages/mechanisms/evm/src/
 * defaultAssets.ts`, commit 513dd66d2b3eb2388065f9923d81aa496e626082). The
 * domain `name` is not cosmetic: it is part of the EIP-712 domain separator, so
 * getting it wrong changes the signature hash and every payment fails
 * verification on-chain. Base mainnet's USDC says "USD Coin"; Base Sepolia's
 * says "USDC".
 */

export interface AssetEntry {
  /** CAIP-2 network id. */
  network: string;
  /** eip155 chain id, from the CAIP-2 reference. */
  chainId: number;
  /** Token contract, EIP-55 checksummed. */
  asset: string;
  /** EIP-712 domain name. */
  name: string;
  /** EIP-712 domain version. */
  version: string;
  decimals: number;
  symbol: string;
  testnet: boolean;
}

const TABLE: readonly AssetEntry[] = [
  {
    network: "eip155:84532",
    chainId: 84532,
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    name: "USDC",
    version: "2",
    decimals: 6,
    symbol: "USDC",
    testnet: true,
  },
  {
    network: "eip155:8453",
    chainId: 8453,
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    name: "USD Coin",
    version: "2",
    decimals: 6,
    symbol: "USDC",
    testnet: false,
  },
];

/** Networks enabled when the config does not say: Base Sepolia only. */
export const DEFAULT_NETWORKS: readonly string[] = ["eip155:84532"];

export function assetTable(): readonly AssetEntry[] {
  return TABLE;
}

export function isSupportedNetwork(network: string): boolean {
  return TABLE.some((entry) => entry.network === network);
}

export function isMainnet(network: string): boolean {
  const entry = TABLE.find((candidate) => candidate.network === network);
  return entry !== undefined && !entry.testnet;
}

export function assetFor(network: string): AssetEntry | undefined {
  return TABLE.find((entry) => entry.network === network);
}

/** Look up by network and contract address; address case is not identity. */
export function assetByContract(network: string, asset: string): AssetEntry | undefined {
  const wanted = asset.toLowerCase();
  return TABLE.find((entry) => entry.network === network && entry.asset.toLowerCase() === wanted);
}

/** `1000` → `0.001` in the asset's decimals, without exponent notation. */
export function decimalString(entry: AssetEntry, atomic: bigint): string {
  const scale = 10n ** BigInt(entry.decimals);
  const whole = atomic / scale;
  const fraction = atomic % scale;
  if (fraction === 0n) return whole.toString();
  return `${whole.toString()}.${fraction
    .toString()
    .padStart(entry.decimals, "0")
    .replace(/0+$/, "")}`;
}

/** `0.001 USDC` */
export function shortAmount(entry: AssetEntry, atomic: bigint): string {
  return `${decimalString(entry, atomic)} ${entry.symbol}`;
}

/** `0.001 USDC (1000 atomic units, 6 decimals)` */
export function humanAmount(entry: AssetEntry, atomic: bigint): string {
  return `${decimalString(entry, atomic)} ${entry.symbol} (${atomic.toString()} atomic units, ${entry.decimals} decimals)`;
}

/** `eip155:84532 [testnet]` */
export function networkLabel(entry: AssetEntry): string {
  return entry.testnet ? `${entry.network} [testnet]` : entry.network;
}
