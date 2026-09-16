import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { mdfFetch } from "./mdf-fetch.ts";

const server = new McpServer({
  name: "mdf-mcp-gateway",
  version: "0.1.0",
});

server.registerTool(
  "mdf_fetch",
  {
    title: "mdf_fetch",
    description:
      "Fetch a URL and return its content as text. Prefers the server's markdown " +
      "representation over HTML when it supports one — smaller and cleaner to read " +
      "into context. Falls back to a plain fetch otherwise.",
    inputSchema: { url: z.string().describe("Absolute http(s) URL to fetch.") },
  },
  async ({ url }) => mdfFetch(url)
);

const transport = new StdioServerTransport();
await server.connect(transport);
