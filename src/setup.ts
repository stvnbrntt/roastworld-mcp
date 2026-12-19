// `roastworld-mcp setup`: asks for the token (hidden), checks it against Roast World, saves it
// privately, and registers the server with Claude Desktop by merging into its existing config.
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, copyFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const userEnvFile = () => process.env.ROAST_WORLD_ENV_FILE ?? join(homedir(), ".config", "roastworld-mcp", ".env");

export function claudeConfigPath(): string {
  if (process.env.ROAST_WORLD_CLAUDE_CONFIG) return process.env.ROAST_WORLD_CLAUDE_CONFIG;
  if (platform() === "darwin") return join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json");
  if (platform() === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
  return join(homedir(), ".config", "Claude", "claude_desktop_config.json");
}

/** How Claude Desktop should launch this server, depending on whether we're running via npx or from a clone. */
export function launchEntry(scriptPath = fileURLToPath(import.meta.url)) {
  const viaNpx = /[\\/]_npx[\\/]/.test(scriptPath);
  const nodeDir = dirname(process.execPath);
  if (!viaNpx) return { command: process.execPath, args: [scriptPath] };
  if (platform() === "win32") return { command: "cmd", args: ["/c", "npx", "-y", "roastworld-mcp"] };
  // Desktop apps on macOS don't inherit the shell PATH, so npx (a node script) can't find node without this.
  return { command: join(nodeDir, "npx"), args: ["-y", "roastworld-mcp"], env: { PATH: `${nodeDir}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin` } };
}

async function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    // Piped input: read the first line.
    let data = "";
    for await (const chunk of stdin) {
      data += chunk;
      if (data.includes("\n")) break;
    }
    return data.split(/\r?\n/)[0].trim();
  }
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve) => {
    let value = "";
    const onData = (s: string) => {
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value.trim());
        }
        if (ch === "\u0003") {
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
        } else if (ch >= " ") {
          value += ch;
          process.stdout.write("*");
        }
      }
    };
    stdin.on("data", onData);
  });
}

async function checkToken(key: string, baseUrl: string): Promise<{ ok: true; roasts: number } | { ok: false; reason: string }> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/v3/public/roasts?page=1&size=1`, {
      headers: { "x-api-key": key, accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) return { ok: true, roasts: ((await res.json()) as { total?: number }).total ?? 0 };
    const msg = await res.text().then((t) => { try { return JSON.parse(t).message; } catch { return t.slice(0, 120); } });
    return { ok: false, reason: `${res.status}${msg ? ` ${msg}` : ""}` };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

export type MergeResult = { status: "added" | "updated"; backup?: string } | { status: "invalid"; error: string } | { status: "no-claude" };

/** Adds or replaces mcpServers.roastworld, keeping every other setting. Never writes a file it can't parse. */
export function mergeClaudeConfig(path: string, entry: object): MergeResult {
  if (!existsSync(path) && !existsSync(dirname(path))) return { status: "no-claude" };
  let cfg: Record<string, unknown> = {};
  let backup: string | undefined;
  if (existsSync(path)) {
    const raw = readFileSync(path, "utf8");
    if (raw.trim()) {
      try {
        cfg = JSON.parse(raw);
      } catch (e) {
        return { status: "invalid", error: (e as Error).message };
      }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return { status: "invalid", error: "top level is not an object" };
      backup = `${path}.roastworld-backup`;
      copyFileSync(path, backup);
    }
  }
  const servers = (cfg.mcpServers && typeof cfg.mcpServers === "object" ? cfg.mcpServers : {}) as Record<string, unknown>;
  const status = servers.roastworld ? "updated" : "added";
  cfg.mcpServers = { ...servers, roastworld: entry };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
  return { status, backup };
}

export async function runSetup(): Promise<number> {
  const baseUrl = process.env.ROAST_WORLD_BASE_URL ?? "https://api.roast.world";
  console.log("roastworld-mcp setup\n");
  console.log("Create a token at roast.world → Settings → API Tokens (turn on feature preview in Settings if you don't see it).\n");

  let key = process.env.ROAST_WORLD_API_KEY ?? "";
  if (key) console.log("Using the token from ROAST_WORLD_API_KEY.");
  for (let attempt = 0; ; attempt++) {
    if (!key) key = await readHidden("Paste your Roast World API token (it won't be shown): ");
    if (!key) {
      console.error("No token entered.");
      return 1;
    }
    process.stdout.write("Checking it with Roast World… ");
    const check = await checkToken(key, baseUrl);
    if (check.ok) {
      console.log(`ok, found ${check.roasts} roast${check.roasts === 1 ? "" : "s"}.`);
      break;
    }
    console.log(`failed (${check.reason}).`);
    if (attempt >= 2 || !process.stdin.isTTY) return 1;
    key = "";
  }

  const envFile = userEnvFile();
  mkdirSync(dirname(envFile), { recursive: true });
  writeFileSync(envFile, `ROAST_WORLD_API_KEY=${key}\n`, { mode: 0o600 });
  try {
    chmodSync(envFile, 0o600);
  } catch {
    /* Windows */
  }
  console.log(`Saved the token to ${envFile} (readable only by you).`);

  const entry = launchEntry();
  const cfgPath = claudeConfigPath();
  const result = mergeClaudeConfig(cfgPath, entry);
  console.log("");
  if (result.status === "added" || result.status === "updated") {
    console.log(`${result.status === "added" ? "Added" : "Updated"} roastworld in Claude Desktop (${cfgPath}).`);
    if (result.backup) console.log(`Your previous config is saved as ${result.backup}.`);
    console.log("\nDone. Fully quit Claude Desktop and reopen it, then ask: \"list my last 5 roasts\".");
  } else if (result.status === "invalid") {
    console.log(`Claude Desktop's config file isn't valid JSON (${result.error}), so I left it alone: ${cfgPath}`);
    console.log("Fix or empty that file and run setup again, or add this under \"mcpServers\" yourself:");
    console.log(JSON.stringify({ roastworld: entry }, null, 2));
  } else {
    console.log("Claude Desktop doesn't seem to be installed, so I didn't change any app settings.");
  }
  const cmd = [entry.command, ...entry.args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
  console.log(`\nOther apps: add a local (stdio) MCP server that runs:\n  ${cmd}`);
  console.log(`For Claude Code:\n  claude mcp add roastworld -- ${cmd}`);
  return 0;
}
