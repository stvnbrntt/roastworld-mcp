// Roast World API client: pagination, on-disk cache, readable errors.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface RoastSummary {
  uid: string;
  roastName: string;
  dateTime: number;
  updatedAt: number;
  weightGreen: number;
  weightRoasted: number;
  totalRoastTime: number;
  preheatTemperature: number;
  serialNumber: number;
  colorMeterScale?: string;
  beanId?: string;
  firstCrackTime?: number;
  firstCrackTemp?: number;
  firstCrackIRTemp?: number;
  deviceType?: string;
  [k: string]: unknown;
}

export interface Bean {
  beanId: string;
  name: string;
  country: string;
  process: string;
  farm: string;
  varieties: string[];
  tags: string[];
  inStock: number;
  createdAt: string;
  [k: string]: unknown;
}

interface Page<T> {
  page: number;
  size: number;
  total: number;
  totalPages: number;
  data: T[];
}

export class RoastWorldError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

const LIST_TTL_MS = 10 * 60 * 1000;

export class RoastWorldClient {
  private baseUrl: string;
  private apiKey: string;
  private cacheDir: string;
  private lists = new Map<string, { at: number; items: unknown[] }>();
  public requestCount = 0;

  constructor(opts: { apiKey: string; baseUrl?: string; cacheDir?: string }) {
    if (!opts.apiKey) {
      throw new RoastWorldError(
        "No API token. Set ROAST_WORLD_API_KEY (roast.world → Settings → API Tokens)."
      );
    }
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? "https://api.roast.world").replace(/\/$/, "");
    this.cacheDir = opts.cacheDir ?? join(homedir(), ".cache", "roastworld-mcp");
  }

  private async get<T>(path: string): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      this.requestCount++;
      let res: Response;
      try {
        res = await fetch(url, {
          headers: { "x-api-key": this.apiKey, accept: "application/json" },
          signal: AbortSignal.timeout(30_000),
        });
      } catch (e) {
        if (attempt < 2) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw new RoastWorldError(`Network error calling Roast World: ${(e as Error).message}`);
      }
      if (res.ok) return (await res.json()) as T;
      const body = await res.text().catch(() => "");
      const msg = safeMessage(body);
      if (res.status >= 500 && attempt < 2) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (res.status === 401) throw new RoastWorldError(`Roast World rejected the token (${msg ?? "invalid token"}).`, 401);
      if (res.status === 403) throw new RoastWorldError(`Roast World refused access (${msg ?? "token revoked or expired"}). Create a new token in roast.world settings.`, 403);
      if (res.status === 404) throw new RoastWorldError(`Not found: ${path}`, 404);
      if (res.status === 429) throw new RoastWorldError(`Roast World daily rate limit hit (${msg ?? "too many requests"}). Cached roasts still work; try new ones tomorrow.`, 429);
      throw new RoastWorldError(`Roast World returned ${res.status}${msg ? `: ${msg}` : ""}`, res.status);
    }
    throw new RoastWorldError("Roast World request failed after retries.");
  }

  private async listAll<T>(path: string, force = false): Promise<T[]> {
    const hit = this.lists.get(path);
    if (!force && hit && Date.now() - hit.at < LIST_TTL_MS) return hit.items as T[];
    const items: T[] = [];
    let page = 1;
    let totalPages = 1;
    do {
      const p = await this.get<Page<T>>(`${path}?page=${page}&size=100`);
      items.push(...(p.data ?? []));
      totalPages = p.totalPages ?? 1;
      page++;
    } while (page <= totalPages && page <= 200);
    this.lists.set(path, { at: Date.now(), items });
    return items;
  }

  /** All roasts, newest first. */
  async listRoasts(force = false): Promise<RoastSummary[]> {
    const items = await this.listAll<RoastSummary>("/api/v3/public/roasts", force);
    return [...items].sort((a, b) => (b.dateTime ?? 0) - (a.dateTime ?? 0));
  }

  async listBeans(force = false): Promise<Bean[]> {
    return this.listAll<Bean>("/api/v3/public/beans", force);
  }

  /**
   * Full roast record including curves. Not in the official spec; reported by community
   * developers as GET /api/v3/public/roasts/{uid}. Cached on disk, refetched when the
   * roast's updatedAt changes.
   */
  async getRoastDetail(uid: string): Promise<Record<string, unknown>> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw new RoastWorldError(`Invalid roast id: ${uid}`);
    const summary = (await this.listRoasts()).find((r) => r.uid === uid);
    const file = join(this.cacheDir, "roasts", `${uid}.json`);
    try {
      const cached = JSON.parse(await readFile(file, "utf8"));
      if (summary && cached.updatedAt === summary.updatedAt) return cached.detail;
      if (!summary && cached.detail) return cached.detail;
    } catch {
      /* no cache */
    }
    const raw = await this.get<unknown>(`/api/v3/public/roasts/${encodeURIComponent(uid)}`);
    const detail = unwrap(raw);
    await mkdir(join(this.cacheDir, "roasts"), { recursive: true });
    await writeFile(file, JSON.stringify({ updatedAt: summary?.updatedAt ?? null, detail }));
    return detail;
  }
}

/** Some APIs wrap a single item as {data: {...}}; accept either shape. */
function unwrap(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (o.data && typeof o.data === "object" && !Array.isArray(o.data)) return o.data as Record<string, unknown>;
    return o;
  }
  throw new RoastWorldError("Unexpected roast detail response.");
}

function safeMessage(body: string): string | undefined {
  try {
    const m = JSON.parse(body)?.message;
    return typeof m === "string" ? m.slice(0, 200) : undefined;
  } catch {
    return body ? body.slice(0, 200) : undefined;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
