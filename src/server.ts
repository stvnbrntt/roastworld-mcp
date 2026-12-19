// MCP tool definitions. Read-only: nothing here writes to Roast World.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RoastWorldClient, RoastWorldError, type Bean, type RoastSummary } from "./client.js";
import { analyze, curveTable, inventory, mmss, normalize, primarySensor, sensorSeries, type Sensor } from "./analysis.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;
const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const json = (o: unknown) => text(JSON.stringify(o, null, 1));
const fail = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
});

const isoDate = (ms: number) => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : null);
const pct = (a?: number, b?: number) => (a && b ? Math.round((a / b) * 1000) / 10 : null);

function beanLabel(b?: Bean) {
  return b ? [b.name, b.country, b.process].filter(Boolean).join(" · ") : null;
}

function summaryRow(r: RoastSummary, beans: Map<string, Bean>) {
  const fc = r.firstCrackTime;
  return {
    uid: r.uid,
    name: r.roastName ?? "(unnamed)",
    date: isoDate(r.dateTime),
    bean: beanLabel(r.beanId ? beans.get(r.beanId) : undefined),
    greenG: r.weightGreen ?? null,
    lossPct: r.weightGreen && r.weightRoasted ? pct(r.weightGreen - r.weightRoasted, r.weightGreen) : null,
    total: r.totalRoastTime ? mmss(r.totalRoastTime) : null,
    firstCrack: fc ? mmss(fc) : null,
    devS: fc && r.totalRoastTime ? Math.round(r.totalRoastTime - fc) : null,
    dtrPct: fc && r.totalRoastTime ? pct(r.totalRoastTime - fc, r.totalRoastTime) : null,
    fcTempC: r.firstCrackTemp ?? null,
    fcIbtsC: r.firstCrackIRTemp ?? null,
    preheatC: r.preheatTemperature ?? null,
    device: r.deviceType ?? null,
  };
}

export function buildServer(client: RoastWorldClient): McpServer {
  const server = new McpServer(
    { name: "roastworld", version: "0.1.0" },
    {
      instructions:
        "Read-only access to the user's Aillio Bullet roasts on Roast World. Temperatures are °C, weights grams, times seconds or m:ss. " +
        "Start with list_roasts to find roast uids, get_roast for computed metrics (phases, DTR, RoR crash/flick), " +
        "get_curve for a downsampled curve, compare_roasts for side-by-side. Prefer the computed metrics over doing arithmetic on raw curves. " +
        "The roast detail endpoint is undocumented; if a curve looks wrong, run inspect_roast_payload and check sampling warnings.",
    }
  );

  async function beanMap() {
    try {
      return new Map((await client.listBeans()).map((b) => [b.beanId, b]));
    } catch {
      return new Map<string, Bean>();
    }
  }
  async function loadRoast(uid: string) {
    const roasts = await client.listRoasts();
    const summary = roasts.find((r) => r.uid === uid);
    if (!summary) throw new RoastWorldError(`No roast with uid ${uid}. Use list_roasts to find one.`);
    const detail = await client.getRoastDetail(uid);
    return { summary, detail, curve: normalize(detail, summary) };
  }

  server.registerTool(
    "list_roasts",
    {
      title: "List roasts",
      description:
        "List the user's roasts, newest first, with summary metrics (first crack, development time, DTR, weight loss, bean). Filter by bean or roast name text and date.",
      inputSchema: {
        search: z.string().optional().describe("Case-insensitive text matched against roast name and bean name/country/process"),
        since: z.string().optional().describe("Only roasts on or after this date, YYYY-MM-DD"),
        until: z.string().optional().describe("Only roasts on or before this date, YYYY-MM-DD"),
        limit: z.number().int().min(1).max(500).default(30),
        refresh: z.boolean().default(false).describe("Bypass the 10-minute list cache"),
      },
      annotations: READ_ONLY,
    },
    async ({ search, since, until, limit, refresh }) => {
      try {
        const [roasts, beans] = await Promise.all([client.listRoasts(refresh), beanMap()]);
        const lo = since ? Date.parse(since) : -Infinity;
        const hi = until ? Date.parse(until) + 86_400_000 : Infinity;
        const q = search?.toLowerCase();
        const rows = roasts
          .filter((r) => r.dateTime >= lo && r.dateTime < hi)
          .map((r) => summaryRow(r, beans))
          .filter((row) => !q || `${row.name} ${row.bean ?? ""}`.toLowerCase().includes(q));
        return json({ totalRoasts: roasts.length, matched: rows.length, shown: Math.min(limit, rows.length), roasts: rows.slice(0, limit) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "get_roast",
    {
      title: "Analyze a roast",
      description:
        "Full analysis of one roast from its curve: event times and temps (turning point, yellowing, first crack, drop), phase lengths and %, development time ratio, RoR at key points, peak RoR, RoR crash and flick detection, weight loss, and control changes (power/fan/drum).",
      inputSchema: {
        uid: z.string().describe("Roast uid from list_roasts"),
        yellowing_c: z.number().min(100).max(200).optional().describe("Only used when the roast has no yellowing mark: temperature at which to call yellowing (default 160 °C on IBTS, 150 °C on the bean probe)"),
      },
      annotations: READ_ONLY,
    },
    async ({ uid, yellowing_c }) => {
      try {
        const [{ summary, curve }, beans] = await Promise.all([loadRoast(uid), beanMap()]);
        const bean = summary.beanId ? beans.get(summary.beanId) : undefined;
        return json({
          uid,
          name: summary.roastName,
          date: isoDate(summary.dateTime),
          device: summary.deviceType ?? null,
          bean: bean ? { name: bean.name, country: bean.country, process: bean.process, farm: bean.farm, varieties: bean.varieties } : null,
          ...analyze(curve, { yellowingC: yellowing_c }),
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "get_curve",
    {
      title: "Get roast curve",
      description:
        "Downsampled roast curve as CSV: time, bean probe and IBTS temps, RoR for each (°C/min), event labels and control changes. Use a 10–30 s interval for whole roasts; narrow the window with from_s/to_s for detail.",
      inputSchema: {
        uid: z.string(),
        interval_s: z.number().min(1).max(120).default(15),
        from_s: z.number().min(0).optional(),
        to_s: z.number().min(0).optional(),
        series: z.array(z.enum(["bt", "ibts", "bt_ror", "ibts_ror"])).optional().describe("Columns to include (default all available)"),
        include_after_drop: z.boolean().default(false),
      },
      annotations: READ_ONLY,
    },
    async ({ uid, interval_s, from_s, to_s, series, include_after_drop }) => {
      try {
        const { curve } = await loadRoast(uid);
        const head = `# roast ${uid}; native sample interval ${curve.intervalS}s (${curve.intervalMethod}); rows every ${Math.max(curve.intervalS, interval_s)}s${curve.warnings.length ? "\n# warning: " + curve.warnings.join(" | ") : ""}\n`;
        return text(head + curveTable(curve, { intervalS: interval_s, fromS: from_s, toS: to_s, series, includeAfterDrop: include_after_drop }));
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "compare_roasts",
    {
      title: "Compare roasts",
      description:
        "Compare 2–8 roasts side by side: key metrics per roast plus an aligned table of temperature and RoR (aligned at charge or at first crack).",
      inputSchema: {
        uids: z.array(z.string()).min(2).max(8),
        sensor: z.enum(["ibts", "bt"]).optional().describe("Sensor for the RoR columns and aligned table (default IBTS)"),
        align: z.enum(["charge", "first_crack"]).default("charge"),
        curve_interval_s: z.number().min(0).max(120).default(30).describe("Row spacing for the aligned curve table; 0 to omit it"),
      },
      annotations: READ_ONLY,
    },
    async ({ uids, sensor, align, curve_interval_s }) => {
      try {
        const beans = await beanMap();
        const loaded = [];
        for (const uid of uids) loaded.push(await loadRoast(uid)); // sequential: gentle on the daily rate limit
        const metrics = loaded.map(({ summary, curve }, i) => {
          const a = analyze(curve);
          const s = primarySensor(curve, sensor as Sensor | undefined);
          const sr = a.ror[s];
          return {
            key: `R${i + 1}`,
            uid: summary.uid,
            name: summary.roastName,
            date: isoDate(summary.dateTime),
            bean: beanLabel(summary.beanId ? beans.get(summary.beanId) : undefined),
            greenG: a.weights.greenG,
            lossPct: a.weights.lossPct,
            preheatC: a.charge.preheatC,
            turningPoint: a.events.turningPoint?.mmss ?? null,
            yellowing: a.events.yellowing ? `${a.events.yellowing.mmss}${a.events.yellowing.estimated ? " (est)" : ""}` : null,
            firstCrack: a.events.firstCrack?.mmss ?? null,
            drop: a.events.drop?.mmss ?? null,
            dryingPct: a.phases.drying?.pct ?? null,
            maillardPct: a.phases.maillard?.pct ?? null,
            devS: a.phases.development?.s ?? null,
            dtrPct: a.developmentTimeRatioPct,
            dropBtC: a.events.drop?.bt ?? null,
            dropIbtsC: a.events.drop?.ibts ?? null,
            peakBtRor: a.ror.peakBeanProbe?.value ?? null,
            rorAtFc: sr?.atFirstCrack ?? null,
            rorAtDrop: sr?.atDrop ?? null,
            crash: sr?.crash?.severity ?? null,
            flicks: sr?.flicks.length ?? null,
            controlChanges: a.controls.changes,
            sensor: s,
            warnings: a.sampling.warnings,
          };
        });

        let table: string | null = null;
        if (curve_interval_s > 0) {
          const series = loaded.map(({ curve }) => {
            const { temps, ror } = sensorSeries(curve, primarySensor(curve, sensor as Sensor | undefined));
            const offsetIdx = align === "first_crack" ? curve.idx.fcStart : 0;
            return { curve, temps: temps!, ror: ror!, offsetS: offsetIdx === undefined ? null : offsetIdx * curve.intervalS };
          });
          const usable = series.filter((s) => s.offsetS !== null);
          if (usable.length) {
            const start = Math.min(...usable.map((s) => -s.offsetS!));
            const end = Math.max(...usable.map((s) => s.curve.dropIndex * s.curve.intervalS - s.offsetS!));
            const headers = ["t", "mmss", ...series.flatMap((_, i) => [`R${i + 1}_temp`, `R${i + 1}_ror`])];
            const rows = [headers.join(",")];
            const t0 = Math.ceil(start / curve_interval_s) * curve_interval_s;
            for (let t = t0; t <= end; t += curve_interval_s) {
              const cells = series.flatMap((s) => {
                if (s.offsetS === null) return ["", ""];
                const i = Math.round((t + s.offsetS) / s.curve.intervalS);
                if (i < 0 || i > s.curve.dropIndex) return ["", ""];
                const f = (v: number) => (Number.isFinite(v) ? String(Math.round(v * 10) / 10) : "");
                return [f(s.temps[i]), f(s.ror[i])];
              });
              rows.push([t, mmss(t), ...cells].join(","));
            }
            table = `# aligned at ${align}${align === "first_crack" ? " (t=0 is first crack; roasts without a first-crack mark are blank)" : ""}\n${rows.join("\n")}`;
          }
        }
        return text(JSON.stringify({ roasts: metrics }, null, 1) + (table ? `\n\n${table}` : ""));
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "list_beans",
    {
      title: "List green beans",
      description: "The user's green beans on Roast World with origin, process, varieties and stock in grams as entered by the user (negative means more was roasted than was logged as bought).",
      inputSchema: {
        search: z.string().optional(),
        in_stock_only: z.boolean().default(false),
        refresh: z.boolean().default(false),
      },
      annotations: READ_ONLY,
    },
    async ({ search, in_stock_only, refresh }) => {
      try {
        const q = search?.toLowerCase();
        const beans = (await client.listBeans(refresh))
          .filter((b) => !in_stock_only || b.inStock > 0)
          .filter((b) => !q || [b.name, b.country, b.process, b.farm, ...(b.varieties ?? []), ...(b.tags ?? [])].join(" ").toLowerCase().includes(q))
          .map((b) => ({ beanId: b.beanId, name: b.name, country: b.country, process: b.process, farm: b.farm, varieties: b.varieties, tags: b.tags, inStockG: b.inStock, ...(Math.abs(b.inStock) > 100_000 ? { note: "stock over 100 kg; probably a data-entry error in Roast World" } : {}), added: b.createdAt }));
        return json({ count: beans.length, beans });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "inspect_roast_payload",
    {
      title: "Inspect raw roast fields",
      description:
        "Debugging aid: shows every field Roast World returned for one roast (scalars in full, arrays as length and a short preview). Use when metrics look off or to discover fields this server doesn't use yet.",
      inputSchema: { uid: z.string() },
      annotations: READ_ONLY,
    },
    async ({ uid }) => {
      try {
        const { detail, curve } = await loadRoast(uid);
        return json({
          sampling: { intervalS: curve.intervalS, method: curve.intervalMethod, warnings: curve.warnings, dropIndex: curve.dropIndex },
          fields: inventory(detail),
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  return server;
}
