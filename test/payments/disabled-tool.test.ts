import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, VERSION } from "../../src/index.ts";
import { mdfFetch } from "../../src/mdf-fetch.ts";
import { allText, fixtureResponse, routedFetch } from "../helpers.ts";

describe("payments disabled: the tool itself", () => {
  test("a confirm_token is ignored when payments are disabled", async () => {
    const url = "https://mdf-demo.bitcryptic.com/testnet/intro";
    const routes = {
      "https://mdf-demo.bitcryptic.com/mdf.json": () => fixtureResponse("mdf-json"),
      [url]: () => fixtureResponse("testnet"),
    };

    const without = allText(
      await mdfFetch(url, { fetchImpl: routedFetch(routes).fetchImpl })
    );
    const withToken = allText(
      await mdfFetch(url, {
        fetchImpl: routedFetch(routes).fetchImpl,
        confirmToken: "0".repeat(32),
      })
    );
    expect(withToken).toBe(without);
  });

  test("the MCP tool is the 0.2.0 tool: one parameter, the original description", async () => {
    const server = createServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);

    const { tools } = await client.listTools();
    expect(tools.length).toBe(1);
    expect(tools[0].name).toBe("mdf_fetch");
    expect(tools[0].description).toBe(
      "Fetch a URL and return its content as text. When the site offers a markdown " +
        "version of the page, that is what comes back; otherwise the response is " +
        "returned as received."
    );
    const schema = tools[0].inputSchema as {
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(schema.properties)).toEqual(["url"]);
    expect(schema.required).toEqual(["url"]);

    const info = client.getServerVersion();
    expect(info?.version).toBe(VERSION);
    await client.close();
    await server.close();
  });
});
