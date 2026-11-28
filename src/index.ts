import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { mdfFetch } from "./mdf-fetch.ts";
import { CONFIG_VAR, loadConfig } from "./config.ts";
import { createPaymentRuntime, type PaymentRuntime } from "./payments/runtime.ts";

export const VERSION = "0.3.0";

const BASE_DESCRIPTION =
  "Fetch a URL and return its content as text. When the site offers a markdown " +
  "version of the page, that is what comes back; otherwise the response is " +
  "returned as received.";

const PAYMENTS_DESCRIPTION =
  BASE_DESCRIPTION +
  " A page that requires payment returns a quote with a confirm_token and charges " +
  "nothing; call again with the same URL and that token to approve the charge.";

export type GatewayOptions = {
  /** Present only when payments are enabled; absent means 0.2.0 behaviour. */
  payments?: PaymentRuntime | null;
};

/** The MCP server, unconnected. `createServer()` with no options pays nothing. */
export function createServer(options: GatewayOptions = {}): McpServer {
  const payments = options.payments ?? undefined;

  const server = new McpServer({
    name: "mdf-mcp-gateway",
    version: VERSION,
  });

  const urlParam = z.string().describe("Absolute http(s) URL to fetch.");
  const confirmParam = z
    .string()
    .optional()
    .describe(
      "The confirm_token from this URL's most recent quote. Pays that quote once; " +
        "omit it to get a quote instead."
    );

  // With payments off the tool is exactly the 0.2.0 tool: one parameter, and the
  // original description.
  server.registerTool(
    "mdf_fetch",
    {
      title: "mdf_fetch",
      description: payments ? PAYMENTS_DESCRIPTION : BASE_DESCRIPTION,
      inputSchema: payments ? { url: urlParam, confirm_token: confirmParam } : { url: urlParam },
    },
    async (args: { url: string; confirm_token?: string }) => {
      const { url, confirm_token } = args;
      return mdfFetch(url, { payments, confirmToken: confirm_token });
    }
  );

  return server;
}

/**
 * Start from the environment. Logs go to stderr — stdout is the MCP transport —
 * and a configuration that cannot be honoured exits non-zero instead of coming
 * up in a state where it might pay wrongly.
 */
export async function main(env: Record<string, string | undefined> = process.env): Promise<void> {
  const loaded = loadConfig(env);
  if (!loaded.ok) {
    for (const error of loaded.errors) {
      console.error(`mdf-mcp-gateway: refusing to start: ${error}`);
    }
    process.exit(1);
  }

  const built = createPaymentRuntime(loaded.config);
  if (!built.ok) {
    for (const error of built.errors) {
      console.error(`mdf-mcp-gateway: refusing to start: ${error}`);
    }
    process.exit(1);
  }

  if (loaded.source) {
    console.error(`mdf-mcp-gateway ${VERSION}: config ${loaded.source}`);
  }
  for (const line of built.log) {
    console.error(`mdf-mcp-gateway ${VERSION}: ${line}`);
  }
  if (!built.runtime && env[CONFIG_VAR] !== undefined) {
    console.error(`mdf-mcp-gateway ${VERSION}: payments are disabled; the gateway will not pay`);
  }

  const server = createServer({ payments: built.runtime });
  await server.connect(new StdioServerTransport());
}

if (import.meta.main) {
  await main();
}
