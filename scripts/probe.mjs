// Saves raw Roast World API responses into ./probe/ (git-ignored) so you can see what your
// account returns. Reads the token from .env; never prints or saves it. Usage: npm run probe
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const env = Object.fromEntries(
  readFileSync(new URL("../.env", import.meta.url), "utf8")
    .split(/\r?\n/)
    .map((l) => l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^(['"])(.*)\1$/, "$2")])
);
const key = process.env.ROAST_WORLD_API_KEY ?? env.ROAST_WORLD_API_KEY;
if (!key) throw new Error("ROAST_WORLD_API_KEY missing from .env");
const base = process.env.ROAST_WORLD_BASE_URL ?? env.ROAST_WORLD_BASE_URL ?? "https://api.roast.world";
const out = new URL("../probe/", import.meta.url);
mkdirSync(out, { recursive: true });

async function get(path, file) {
  const t0 = Date.now();
  const res = await fetch(base + path, { headers: { "x-api-key": key, accept: "application/json" } });
  const text = await res.text();
  console.log(`${res.status} GET ${path} (${Date.now() - t0} ms, ${text.length} bytes)`);
  writeFileSync(new URL(file, out), text.includes(key) ? "[response echoed the token; not saved]" : text);
  try { return JSON.parse(text); } catch { return null; }
}

const list = await get("/api/v3/public/roasts?page=1&size=100", "roasts-page1.json");
await get("/api/v3/public/beans?page=1&size=100", "beans-page1.json");
const newest = [...(list?.data ?? [])].sort((a, b) => b.dateTime - a.dateTime).slice(0, 3);
for (const [i, r] of newest.entries()) await get(`/api/v3/public/roasts/${r.uid}`, `roast-detail-${i + 1}.json`);
console.log("\nSaved to ./probe/");
