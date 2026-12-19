// End to end: launches the real MCP server over stdio and calls every tool, against either a
// mock of Roast World serving the synthetic fixtures (default) or the live API (RW_LIVE=1).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const LIVE = process.env.RW_LIVE === "1" || process.argv.includes("--live");
// Fixtures sit beside this file in test/, or at ../test/fixtures when run as the dist/ bundle.
const fixtureDir = [new URL("./fixtures/", import.meta.url), new URL("../test/fixtures/", import.meta.url)].find((u) => existsSync(u))!;
const fx = (f: string) => readFileSync(new URL(f, fixtureDir), "utf8");
const KEY = "test-key";
let http: Server | undefined;
let baseUrl = "https://api.roast.world";
let client: Client;
let hits: string[] = [];

function mockApi(): Promise<string> {
  const roasts = JSON.parse(fx("roasts-page1.json"));
  const details = new Map([1, 2, 3].map((n) => [JSON.parse(fx(`roast-detail-${n}.json`)).uid, fx(`roast-detail-${n}.json`)]));
  http = createServer((req, res) => {
    hits.push(req.url!);
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (req.headers["x-api-key"] !== KEY) return send(401, { message: "Invalid API token" });
    const url = new URL(req.url!, "http://x");
    if (url.pathname === "/api/v3/public/roasts") {
      // Serve in pages of 8 to exercise pagination regardless of requested size.
      const page = Number(url.searchParams.get("page") ?? 1);
      const size = 8;
      const data = roasts.data.slice((page - 1) * size, page * size);
      return send(200, { page, size, total: roasts.data.length, totalPages: Math.ceil(roasts.data.length / size), data });
    }
    if (url.pathname === "/api/v3/public/beans") return send(200, fx("beans-page1.json"));
    const m = url.pathname.match(/^\/api\/v3\/public\/roasts\/([^/]+)$/);
    if (m && details.has(m[1])) return send(200, details.get(m[1])!);
    if (m) return send(429, { message: "Daily token rate limit exceeded" });
    send(404, { message: "not found" });
  });
  return new Promise((r) => http!.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(http!.address() as { port: number }).port}`)));
}

async function connect(env: Record<string, string>) {
  const c = new Client({ name: "e2e", version: "0" });
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [process.env.RW_SERVER ?? new URL("../dist/roastworld-mcp.js", import.meta.url).pathname],
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
      stderr: "pipe",
    })
  );
  return c;
}

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: !!r.isError, text: r.content.map((x) => x.text).join("") };
};

before(async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "rw-cache-"));
  if (LIVE) client = await connect({ ROAST_WORLD_CACHE_DIR: cacheDir, ...(process.env.ROAST_WORLD_ENV_FILE ? { ROAST_WORLD_ENV_FILE: process.env.ROAST_WORLD_ENV_FILE } : {}) });
  else {
    baseUrl = await mockApi();
    client = await connect({ ROAST_WORLD_API_KEY: KEY, ROAST_WORLD_BASE_URL: baseUrl, ROAST_WORLD_CACHE_DIR: cacheDir });
  }
});
after(async () => {
  await client?.close();
  http?.close();
});

let newest: string[] = [];

test("tools are listed and all read-only", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["compare_roasts", "get_curve", "get_roast", "inspect_roast_payload", "list_beans", "list_roasts"]);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, t.name);
});

test("list_roasts pages through everything and joins beans", async () => {
  const r = await call("list_roasts", { limit: 5 });
  assert.equal(r.isError, false, r.text);
  const o = JSON.parse(r.text);
  assert.ok(o.totalRoasts >= 3);
  if (!LIVE) assert.equal(o.totalRoasts, 12, "both mock pages fetched");
  assert.equal(o.roasts.length, 5);
  assert.ok(o.roasts[0].date >= o.roasts[1].date, "newest first");
  newest = o.roasts.slice(0, 3).map((x: { uid: string }) => x.uid);
  const all = JSON.parse((await call("list_roasts", { limit: 500 })).text);
  assert.ok(all.roasts.some((x: { bean: string | null }) => x.bean), "bean names joined");
  const k = await call("list_roasts", { search: "kenya", limit: 100 });
  for (const row of JSON.parse(k.text).roasts) assert.match(`${row.name} ${row.bean}`.toLowerCase(), /kenya/);
});

test("get_roast returns analysis for a real curve", async () => {
  const r = await call("get_roast", { uid: newest[0] });
  assert.equal(r.isError, false, r.text);
  const a = JSON.parse(r.text);
  assert.ok(a.sampling.intervalS > 0);
  assert.ok(a.events.firstCrack, "first crack found");
  assert.ok(a.developmentTimeRatioPct > 0);
  assert.ok(a.ror.bt || a.ror.ibts);
  assert.ok(a.controls.changes > 0);
});

test("get_curve returns a compact CSV", async () => {
  const r = await call("get_curve", { uid: newest[0], interval_s: 20 });
  assert.equal(r.isError, false, r.text);
  const rows = r.text.split("\n").filter((l) => !l.startsWith("#"));
  assert.match(rows[0], /^t,mmss,/);
  assert.ok(rows.length > 10 && rows.length < 80, `${rows.length} rows`);
  const w = await call("get_curve", { uid: newest[0], interval_s: 5, from_s: 300, to_s: 360 });
  assert.ok(w.text.split("\n").filter((l) => /^\d/.test(l)).length <= 13);
});

test("compare_roasts lines up roasts at first crack", async () => {
  const r = await call("compare_roasts", { uids: newest, align: "first_crack", curve_interval_s: 30 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /aligned at first_crack/);
  assert.match(r.text, /R3_ror/);
  assert.ok(r.text.split("\n").some((l) => l.startsWith("0,0:00,")), "row at first crack");
});

test("list_beans and inspect_roast_payload", async () => {
  const b = JSON.parse((await call("list_beans", { in_stock_only: true })).text);
  assert.ok(b.beans.every((x: { inStockG: number }) => x.inStockG > 0));
  const i = JSON.parse((await call("inspect_roast_payload", { uid: newest[0] })).text);
  assert.equal(i.fields.beanTemperature.type, "array");
});

test("second call is served from cache", { skip: LIVE }, async () => {
  hits = [];
  await call("get_roast", { uid: newest[0] });
  assert.equal(hits.filter((h) => h.includes(newest[0])).length, 0, "detail came from disk cache");
});

test("errors are readable", { skip: LIVE }, async () => {
  const unknown = await call("get_roast", { uid: "doesNotExist" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /No roast with uid/);
  const bad = await connect({ ROAST_WORLD_API_KEY: "wrong", ROAST_WORLD_BASE_URL: baseUrl, ROAST_WORLD_CACHE_DIR: mkdtempSync(join(tmpdir(), "rw-")) });
  const r = (await bad.callTool({ name: "list_roasts", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /rejected the token/);
  await bad.close();
});

test("live: analyze roasts spread across the whole history", { skip: !LIVE }, async (t) => {
  const all = JSON.parse((await call("list_roasts", { limit: 500 })).text).roasts as { uid: string; name: string; date: string }[];
  const pick = Array.from({ length: Math.min(8, all.length) }, (_, k) => all[Math.round((k * (all.length - 1)) / 7)]);
  const seen = new Set<string>();
  for (const r of pick) {
    if (seen.has(r.uid)) continue;
    seen.add(r.uid);
    const res = await call("get_roast", { uid: r.uid });
    if (res.isError) {
      t.diagnostic(`${r.date} ${r.name}: ERROR ${res.text}`);
      assert.fail(`${r.name}: ${res.text}`);
    }
    const a = JSON.parse(res.text);
    t.diagnostic(
      `${r.date} ${r.name} | ${a.sampling.intervalS}s via ${a.sampling.method} | samples ${a.sampling.samples} | ${a.sampling.actionTimes} | FC ${a.events.firstCrack?.mmss ?? "-"} drop ${a.events.drop.mmss} DTR ${a.developmentTimeRatioPct} | crash ${a.ror.ibts?.crash?.severity ?? a.ror.bt?.crash?.severity ?? "-"} | warnings ${a.sampling.warnings.length ? a.sampling.warnings.join("; ") : "none"}`
    );
    assert.ok(a.events.drop.t > 0);
  }
});
