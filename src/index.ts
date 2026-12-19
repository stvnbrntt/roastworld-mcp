#!/usr/bin/env node
// Local stdio entry point. Token comes from ROAST_WORLD_API_KEY or a .env file beside the project.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RoastWorldClient } from "./client.js";
import { loadEnv } from "./env.js";
import { buildServer } from "./server.js";

loadEnv();
const key = process.env.ROAST_WORLD_API_KEY ?? "";
if (!key) {
  console.error("roastworld-mcp: ROAST_WORLD_API_KEY is not set (env var or .env file in the project folder).");
  process.exit(1);
}
const client = new RoastWorldClient({
  apiKey: key,
  baseUrl: process.env.ROAST_WORLD_BASE_URL,
  cacheDir: process.env.ROAST_WORLD_CACHE_DIR,
});
await buildServer(client).connect(new StdioServerTransport());
console.error("roastworld-mcp ready");
