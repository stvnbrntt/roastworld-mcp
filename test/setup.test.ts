// Tests for `roastworld-mcp setup`: config merging and the full command against a mock API.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir, platform } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { launchEntry, mergeClaudeConfig } from "../src/setup.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "rw-setup-"));
const entry = { command: "/usr/bin/node", args: ["/x/dist/roastworld-mcp.js"] };

test("merge keeps Claude's existing settings and other servers, and backs up", () => {
  const dir = tmp();
  const file = join(dir, "claude_desktop_config.json");
  const existing = { preferences: { askWhereToSaveDownloads: true, nested: { a: 1 } }, mcpServers: { other: { command: "x" } } };
  writeFileSync(file, JSON.stringify(existing, null, 2));
  const r = mergeClaudeConfig(file, entry);
  assert.equal(r.status, "added");
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(cfg.preferences, existing.preferences);
  assert.deepEqual(cfg.mcpServers.other, { command: "x" });
  assert.deepEqual(cfg.mcpServers.roastworld, entry);
  assert.deepEqual(JSON.parse(readFileSync(`${file}.roastworld-backup`, "utf8")), existing);
  assert.equal(mergeClaudeConfig(file, entry).status, "updated", "running setup twice is safe");
  assert.equal(Object.keys(JSON.parse(readFileSync(file, "utf8")).mcpServers).length, 2);
});

test("merge never writes a file it can't parse", () => {
  const dir = tmp();
  const file = join(dir, "claude_desktop_config.json");
  const broken = '{\n  "preferences": {}\n{\n  "mcpServers": {}\n}\n}';
  writeFileSync(file, broken);
  const r = mergeClaudeConfig(file, entry);
  assert.equal(r.status, "invalid");
  assert.equal(readFileSync(file, "utf8"), broken);
});

test("merge creates the file when Claude is installed but has no config yet, and skips when Claude isn't installed", () => {
  const dir = tmp();
  const file = join(dir, "claude_desktop_config.json");
  assert.equal(mergeClaudeConfig(file, entry).status, "added");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { mcpServers: { roastworld: entry } });
  writeFileSync(file, "  \n");
  assert.equal(mergeClaudeConfig(file, entry).status, "added", "empty file");
  assert.equal(mergeClaudeConfig(join(dir, "nope", "claude_desktop_config.json"), entry).status, "no-claude");
});

test("launch entry: npx install vs cloned checkout", () => {
  const npx = launchEntry("/Users/a/.npm/_npx/abc123/node_modules/roastworld-mcp/dist/roastworld-mcp.js");
  if (platform() === "win32") assert.deepEqual(npx.args, ["/c", "npx", "-y", "roastworld-mcp"]);
  else {
    assert.match(npx.command, /npx$/);
    assert.deepEqual(npx.args, ["-y", "roastworld-mcp"]);
    assert.ok(npx.env!.PATH.startsWith(join(process.execPath, "..")), "node's folder is on PATH for desktop apps");
  }
  const clone = launchEntry("/Users/a/code/roastworld-mcp/dist/roastworld-mcp.js");
  assert.equal(clone.command, process.execPath);
  assert.deepEqual(clone.args, ["/Users/a/code/roastworld-mcp/dist/roastworld-mcp.js"]);
});

// Full command, run as the built bundle with a mock Roast World API.
let http: Server;
let base = "";
before(async () => {
  http = createServer((req, res) => {
    res.writeHead(req.headers["x-api-key"] === "good-token" ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(req.headers["x-api-key"] === "good-token" ? { page: 1, size: 1, total: 12, totalPages: 12, data: [] } : { message: "Invalid API token" }));
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
});
after(() => http.close());

function runSetupCli(home: string, cfg: string, stdin: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL("../dist/roastworld-mcp.js", import.meta.url).pathname, "setup"], {
      env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ROAST_WORLD_BASE_URL: base, ROAST_WORLD_CLAUDE_CONFIG: cfg },
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code: code ?? -1, out }));
    p.stdin.end(stdin);
  });
}

test("setup: checks the token, saves it privately, adds itself to Claude", async () => {
  const home = tmp();
  mkdirSync(join(home, "Claude"));
  const cfg = join(home, "Claude", "claude_desktop_config.json");
  writeFileSync(cfg, JSON.stringify({ preferences: { keep: true } }));
  const r = await runSetupCli(home, cfg, "good-token\n");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /found 12 roasts/);
  assert.doesNotMatch(r.out, /good-token/, "token is never printed");
  const envFile = join(home, ".config", "roastworld-mcp", ".env");
  assert.equal(readFileSync(envFile, "utf8"), "ROAST_WORLD_API_KEY=good-token\n");
  if (platform() !== "win32") assert.equal(statSync(envFile).mode & 0o777, 0o600);
  const merged = JSON.parse(readFileSync(cfg, "utf8"));
  assert.deepEqual(merged.preferences, { keep: true });
  assert.ok(merged.mcpServers.roastworld.args.join(" ").includes("roastworld-mcp"));
});

test("setup: a bad token saves nothing and changes nothing", async () => {
  const home = tmp();
  mkdirSync(join(home, "Claude"));
  const cfg = join(home, "Claude", "claude_desktop_config.json");
  writeFileSync(cfg, "{}");
  const r = await runSetupCli(home, cfg, "wrong\n");
  assert.equal(r.code, 1);
  assert.match(r.out, /401 Invalid API token/);
  assert.equal(existsSync(join(home, ".config", "roastworld-mcp", ".env")), false);
  assert.equal(readFileSync(cfg, "utf8"), "{}");
});
