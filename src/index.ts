import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { mdfFetch } from "./mdf-fetch.ts";

const VERSION = "0.2.0";

const server = new McpServer({
  name: "mdf-mcp-gateway",
  version: VERSION,
});

server.registerTool(
  "mdf_fetch",
  {
    title: "mdf_fetch",
    description:
      "Fetch a URL and return its content as text. When the site offers a markdown " +
      "version of the page, that is what comes back; otherwise the response is " +
      "returned as received.",
    inputSchema: { url: z.string().describe("Absolute http(s) URL to fetch.") },
  },
  async ({ url }) => mdfFetch(url)
);

const transport = new StdioServerTransport();
await server.connect(transport);
