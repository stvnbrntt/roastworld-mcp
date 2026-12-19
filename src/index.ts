#!/usr/bin/env node
// Entry point. `roastworld-mcp` runs the MCP server over stdio; `roastworld-mcp setup` configures it.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RoastWorldClient } from "./client.js";
import { loadEnv } from "./env.js";
import { buildServer } from "./server.js";
import { runSetup } from "./setup.js";

const arg = process.argv[2];
if (arg === "setup") process.exit(await runSetup());
if (arg === "--help" || arg === "-h") {
  console.log("roastworld-mcp        run the MCP server (stdio)\nroastworld-mcp setup  save your Roast World token and add the server to Claude Desktop");
  process.exit(0);
}

loadEnv();
const key = process.env.ROAST_WORLD_API_KEY ?? "";
if (!key) {
  console.error("roastworld-mcp: no Roast World API token found. Run `npx roastworld-mcp setup` first.");
  process.exit(1);
}
const client = new RoastWorldClient({
  apiKey: key,
  baseUrl: process.env.ROAST_WORLD_BASE_URL,
  cacheDir: process.env.ROAST_WORLD_CACHE_DIR,
});
await buildServer(client).connect(new StdioServerTransport());
console.error("roastworld-mcp ready");
