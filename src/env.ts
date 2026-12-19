// Loads ROAST_WORLD_* settings from a .env file so the token never has to live in an MCP client config.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function loadEnv(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.ROAST_WORLD_ENV_FILE,
    join(here, "..", ".env"), // a cloned checkout
    join(homedir(), ".config", "roastworld-mcp", ".env"), // written by `roastworld-mcp setup`
    join(process.cwd(), ".env"),
  ].filter(Boolean) as string[];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?(ROAST_WORLD_[A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      const value = m[2].replace(/^(['"])(.*)\1$/, "$2");
      if (process.env[m[1]] === undefined) process.env[m[1]] = value;
    }
    return;
  }
}
