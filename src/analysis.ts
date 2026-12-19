// Turns a raw Roast World roast record into metrics an agent can reason about.
// The detail endpoint is undocumented, so every field lookup is defensive and every
// inference (sample interval, estimated events) is reported back with how it was made.

export type Sensor = "ibts" | "bt";

export interface Action {
  type: string;
  second: number;
  setting: number | string;
}

export interface Curve {
  intervalS: number;
  intervalMethod: string;
  warnings: string[];
  bt?: number[];
  ibts?: number[];
  /** Roast World's own RoR curves (°C/min), when present. */
  btRor?: number[];
  ibtsRor?: number[];
  rorSource: string;
  actionTimeUnit: "samples" | "seconds";
  dropIndex: number;
  idx: { yellowing?: number; fcStart?: number; fcEnd?: number; scStart?: number; scEnd?: number };
  actions: Action[];
  summary: Record<string, unknown>;
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(+v) ? +v : undefined;

function pickArray(o: Record<string, unknown>, keys: string[]): number[] | undefined {
  for (const k of keys) {
    const v = o[k];
    if (Array.isArray(v) && v.length > 1) {
      const arr = v.map((x) => num(x) ?? NaN);
      if (arr.filter(Number.isFinite).length > 1) return arr;
    }
  }
  return undefined;
}

function pickNum(o: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = num(o[k]);
    if (v !== undefined) return v;
  }
  return undefined;
}

/** Index fields use 0 for "not set". */
function pickIndex(o: Record<string, unknown>, keys: string[], len: number): number | undefined {
  const v = pickNum(o, keys);
  return v !== undefined && v > 0 && v < len ? Math.round(v) : undefined;
}

const COMMON_INTERVALS = [0.25, 0.5, 1, 2, 3, 5];
function snap(x: number): number {
  for (const c of COMMON_INTERVALS) if (Math.abs(x - c) / c < 0.08) return c;
  return Math.round(x * 1000) / 1000;
}

export function normalize(detail: Record<string, unknown>, summary: Record<string, unknown> = {}): Curve {
  const merged = { ...summary, ...detail };
  const bt = pickArray(detail, ["beanTemperature", "beanTemp", "bt", "BT"]);
  const ibtsRaw = pickArray(detail, ["ibtsTemperature", "ibtsTemp", "irTemperature", "ibts", "IBTS"]);
  const len = Math.max(bt?.length ?? 0, ibtsRaw?.length ?? 0);
  if (len < 2) {
    throw new Error(
      "This roast record has no temperature curve (no beanTemperature or ibtsTemperature array). Run inspect_roast_payload to see which fields came back."
    );
  }
  const warnings: string[] = [];
  const idx = {
    yellowing: pickIndex(detail, ["indexYellowingStart", "indexYellowing", "indexDryEnd"], len),
    fcStart: pickIndex(detail, ["indexFirstCrackStart", "indexFirstCrack"], len),
    fcEnd: pickIndex(detail, ["indexFirstCrackEnd"], len),
    scStart: pickIndex(detail, ["indexSecondCrackStart", "indexSecondCrack"], len),
    scEnd: pickIndex(detail, ["indexSecondCrackEnd"], len),
  };

  // Sample interval: cross-check every source we have, prefer the one tied to a real event.
  const total = pickNum(merged, ["totalRoastTime"]);
  const fcTime = pickNum(merged, ["firstCrackTime"]);
  const candidates: { method: string; value: number }[] = [];
  if (fcTime && idx.fcStart) candidates.push({ method: "firstCrackTime ÷ first-crack index", value: fcTime / idx.fcStart });
  const rateHz = pickNum(detail, ["sampleRate", "samplingRate", "sampleRateHz"]);
  if (rateHz && rateHz > 0) candidates.push({ method: "sampleRate field (Hz)", value: 1 / rateHz });
  const intervalField = pickNum(detail, ["sampleInterval", "samplingInterval", "intervalSeconds"]);
  if (intervalField && intervalField > 0) candidates.push({ method: "sampleInterval field (s)", value: intervalField });
  if (total) candidates.push({ method: "totalRoastTime ÷ samples", value: total / (len - 1) });

  let intervalS = 1;
  let intervalMethod = "assumed 1 s (no timing information found)";
  if (candidates.length) {
    // Prefer a source that lands on a standard logging rate (e.g. 0.5 s); fall back to priority order.
    const isStandard = (v: number) => COMMON_INTERVALS.some((c) => Math.abs(v - c) / c < 0.08);
    const chosen = candidates.find((c) => isStandard(c.value)) ?? candidates[0];
    intervalS = snap(chosen.value);
    intervalMethod = chosen.method;
    for (const c of candidates) {
      if (c !== chosen && Math.abs(c.value - chosen.value) / chosen.value > 0.15) {
        warnings.push(
          `Sample interval disagreement: ${chosen.method} gives ${chosen.value.toFixed(3)} s but ${c.method} gives ${c.value.toFixed(3)} s. Using ${intervalS} s; check event times against Roast World.`
        );
      }
    }
  } else warnings.push("No timing information found; assuming 1 sample per second.");

  let dropIndex = len - 1;
  if (total) dropIndex = Math.min(len - 1, Math.round(total / intervalS));

  // IBTS reports a 25 °C placeholder for the first few seconds (sometimes after one stale
  // reading) before climbing from cold. Blank everything up to the last placeholder.
  let ibts = ibtsRaw;
  if (ibtsRaw) {
    let lastBad = -1;
    const scan = Math.min(ibtsRaw.length, Math.round(60 / intervalS));
    for (let i = 0; i < scan; i++) if (!(ibtsRaw[i] > 30)) lastBad = i;
    ibts = lastBad >= 0 ? ibtsRaw.map((v, i) => (i <= lastBad ? NaN : v)) : ibtsRaw;
  }

  const btRorRaw = pickArray(detail, ["beanDerivative", "beanRor", "btRor"]);
  const ibtsRorRaw = pickArray(detail, ["ibtsDerivative", "ibtsRor"]);
  const usable = (a?: number[]) => (a && a.length === len ? a : undefined);
  const half = Math.max(1, Math.round(2.5 / intervalS));
  const btRor = usable(btRorRaw) ? smooth(btRorRaw!, half) : bt ? rateOfRise(bt, intervalS) : undefined;
  let ibtsRor = usable(ibtsRorRaw) ? smooth(ibtsRorRaw!, half) : ibts ? rateOfRise(ibts, intervalS) : undefined;
  if (ibtsRor && ibts) ibtsRor = ibtsRor.map((v, i) => (Number.isFinite(ibts![i]) ? v : NaN));
  const rorSource =
    usable(btRorRaw) || usable(ibtsRorRaw)
      ? "Roast World's own RoR (beanDerivative / ibtsDerivative), lightly smoothed over 5 s"
      : "computed: change over trailing 30 s of lightly smoothed temperature";

  const rawActions = Array.isArray(detail.actions) ? detail.actions : [];
  const actions: Action[] = rawActions
    .map((a) => a as Record<string, unknown>)
    .filter((a) => a && num(a.second) !== undefined)
    .map((a) => ({
      type: String(a.type ?? a.name ?? "unknown"),
      second: num(a.second)!,
      setting: (num(a.setting) ?? (a.setting as string)) ?? (num(a.value) ?? (a.value as string)),
    }))
    .sort((a, b) => a.second - b.second);

  // Observed on real Bullet data: action "second" values are sample indices (2 Hz), e.g. 1187
  // in a 621 s roast. Treat them as indices unless they could not fit in the curve.
  let actionTimeUnit: "samples" | "seconds" = "samples";
  const maxAction = actions.length ? actions[actions.length - 1].second : 0;
  if (maxAction > len - 1) actionTimeUnit = "seconds";
  if (actionTimeUnit === "samples") for (const a of actions) a.second = Math.round(a.second * intervalS * 10) / 10;

  return { intervalS, intervalMethod, warnings, bt, ibts, btRor, ibtsRor, rorSource, actionTimeUnit, dropIndex, idx, actions, summary: merged };
}

/** Centred moving average that skips NaNs. */
function smooth(a: number[], half: number): number[] {
  return a.map((_, i) => {
    let s = 0;
    let n = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(a.length - 1, i + half); j++) {
      if (Number.isFinite(a[j])) {
        s += a[j];
        n++;
      }
    }
    return n ? s / n : NaN;
  });
}

/** Rate of rise in °C/min: change over a trailing 30 s span of lightly smoothed temps. */
export function rateOfRise(temps: number[], intervalS: number, spanS = 30): number[] {
  const sm = smooth(temps, Math.max(1, Math.round(2.5 / intervalS)));
  const k = Math.max(1, Math.round(spanS / intervalS));
  return sm.map((v, i) => (i < k ? NaN : ((v - sm[i - k]) / (k * intervalS)) * 60));
}

const r1 = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

export interface SensorRor {
  atYellowing: number | null;
  atFirstCrack: number | null;
  atDrop: number | null;
  crash: { detected: boolean; severity: "none" | "mild" | "moderate" | "steep"; dropPct: number | null; from: number | null; to: number | null; withinS: number } | null;
  flicks: { t: number; mmss: string; riseCPerMin: number }[];
}

export interface Analysis {
  sampling: { intervalS: number; method: string; samples: number; actionTimes: string; warnings: string[] };
  events: Record<string, { t: number; mmss: string; bt: number | null; ibts: number | null; estimated?: string } | null>;
  phases: { drying: Phase | null; maillard: Phase | null; development: Phase | null };
  developmentTimeRatioPct: number | null;
  ror: {
    unit: string;
    source: string;
    rules: { crash: string; flick: string };
    peakBeanProbe: { value: number | null; t: number; mmss: string } | null;
    bt: SensorRor | null;
    ibts: SensorRor | null;
  };
  weights: { greenG: number | null; roastedG: number | null; lossPct: number | null };
  charge: { preheatC: number | null; drumChargeC: number | null; beanChargeC: number | null };
  controls: { changes: number; byType: Record<string, { mmss: string; setting: number | string }[]> };
}
interface Phase {
  s: number;
  pct: number;
}

export const mmss = (s: number) => {
  const sign = s < 0 ? "-" : "";
  const a = Math.abs(Math.round(s));
  return `${sign}${Math.floor(a / 60)}:${String(a % 60).padStart(2, "0")}`;
};

export function primarySensor(c: Curve, wanted?: Sensor): Sensor {
  if (wanted === "bt" && c.bt) return "bt";
  if (wanted === "ibts" && c.ibts) return "ibts";
  return c.ibts ? "ibts" : "bt";
}

export function sensorSeries(c: Curve, s: Sensor) {
  return s === "ibts" ? { temps: c.ibts, ror: c.ibtsRor } : { temps: c.bt, ror: c.btRor };
}

const CRASH_PCT = 40;
const CRASH_WINDOW_S = 60;
const FLICK = 1.5;
const FLICK_SMOOTH_HALF_S = 7.5;

function sensorRor(ror: number[] | undefined, dt: number, from: number, yellowing: number | undefined, fc: number | undefined, drop: number): SensorRor | null {
  if (!ror) return null;
  const v = (i: number | undefined) => (i === undefined ? null : r1(ror[i]));
  let crash: SensorRor["crash"] = null;
  if (fc !== undefined && Number.isFinite(ror[fc])) {
    const end = Math.min(drop, fc + Math.round(CRASH_WINDOW_S / dt));
    let lo = ror[fc];
    for (let i = fc; i <= end; i++) if (Number.isFinite(ror[i]) && ror[i] < lo) lo = ror[i];
    const pct = ror[fc] > 0 ? ((ror[fc] - lo) / ror[fc]) * 100 : null;
    const detected = (pct !== null && pct >= CRASH_PCT) || lo <= 1;
    crash = {
      detected,
      severity: pct === null ? "none" : pct >= 60 || lo <= 1 ? "steep" : pct >= CRASH_PCT ? "moderate" : pct >= 25 ? "mild" : "none",
      dropPct: r1(pct ?? undefined),
      from: r1(ror[fc]),
      to: r1(lo),
      withinS: Math.round((end - fc) * dt),
    };
  }
  // Flicks: after the start point, any rebound above the lowest RoR seen since. Measured on a
  // 15 s smoothed copy: on real Bullet data the 5 s RoR wobbles ±1.5 °C/min on its own.
  const flicks: SensorRor["flicks"] = [];
  const sm = smooth(ror, Math.max(1, Math.round(FLICK_SMOOTH_HALF_S / dt)));
  let lo = Infinity;
  for (let i = from; i <= drop; i++) {
    if (!Number.isFinite(sm[i])) continue;
    if (sm[i] < lo) lo = sm[i];
    else if (sm[i] - lo >= FLICK) {
      flicks.push({ t: Math.round(i * dt), mmss: mmss(i * dt), riseCPerMin: r1(sm[i] - lo)! });
      lo = sm[i];
    }
  }
  return { atYellowing: v(yellowing), atFirstCrack: v(fc), atDrop: v(drop), crash, flicks };
}

export interface AnalyzeOptions {
  /** Temperature used to estimate yellowing when the roast has no yellowing mark. */
  yellowingC?: number;
}

export function analyze(c: Curve, opts: AnalyzeOptions = {}): Analysis {
  const dt = c.intervalS;
  const at = (i: number) => ({ t: Math.round(i * dt), mmss: mmss(i * dt), bt: r1(c.bt?.[i]), ibts: r1(c.ibts?.[i]) });
  const drop = c.dropIndex;
  const total = drop * dt;

  // Turning point from the bean probe: IBTS starts cold and never dips.
  const tpSeries = c.bt ?? c.ibts!;
  let tp = 0;
  const tpEnd = Math.min(drop, Math.round(180 / dt));
  for (let i = 1; i <= tpEnd; i++) if (tpSeries[i] < tpSeries[tp]) tp = i;

  let yellowing = c.idx.yellowing;
  let yellowingNote: string | undefined;
  if (!yellowing) {
    const useIbts = !!c.ibts;
    const threshold = opts.yellowingC ?? (useIbts ? 160 : 150);
    const series = useIbts ? c.ibts! : c.bt!;
    for (let i = tp; i <= drop; i++)
      if (series[i] >= threshold) {
        yellowing = i;
        yellowingNote = `no yellowing mark; estimated where ${useIbts ? "IBTS" : "bean probe"} first reaches ${threshold} °C`;
        break;
      }
  }
  const fc = c.idx.fcStart;

  const events: Analysis["events"] = {
    charge: at(0),
    turningPoint: tp > 0 ? at(tp) : null,
    yellowing: yellowing ? { ...at(yellowing), ...(yellowingNote ? { estimated: yellowingNote } : {}) } : null,
    firstCrack: fc ? at(fc) : null,
    firstCrackEnd: c.idx.fcEnd ? at(c.idx.fcEnd) : null,
    secondCrack: c.idx.scStart ? at(c.idx.scStart) : null,
    drop: at(drop),
  };

  const phase = (a?: number, b?: number): Phase | null =>
    a !== undefined && b !== undefined && b > a && total > 0
      ? { s: Math.round((b - a) * dt), pct: Math.round(((b - a) * dt * 1000) / total) / 10 }
      : null;
  const phases = { drying: phase(0, yellowing), maillard: phase(yellowing, fc), development: phase(fc, drop) };

  // RoR is noise right after charge; start looking a minute past the turning point.
  const settle = Math.min(drop, tp + Math.round(60 / dt));
  let peakI = -1;
  if (c.btRor) for (let i = settle; i <= drop; i++) if (Number.isFinite(c.btRor[i]) && (peakI < 0 || c.btRor[i] > c.btRor[peakI])) peakI = i;
  const flickFrom = peakI >= 0 ? peakI : settle;

  const green = num(c.summary.weightGreen);
  const roasted = num(c.summary.weightRoasted) || undefined; // 0 means not logged
  const byType: Analysis["controls"]["byType"] = {};
  for (const a of c.actions) (byType[a.type] ??= []).push({ mmss: mmss(a.second), setting: a.setting });

  return {
    sampling: {
      intervalS: dt,
      method: c.intervalMethod,
      samples: Math.max(c.bt?.length ?? 0, c.ibts?.length ?? 0),
      actionTimes: c.actionTimeUnit === "samples" ? "control-change times converted from sample index" : "control-change times taken as seconds",
      warnings: c.warnings,
    },
    events,
    phases,
    developmentTimeRatioPct: phases.development?.pct ?? null,
    ror: {
      unit: "°C/min",
      source: c.rorSource,
      rules: {
        crash: `RoR falls ≥${CRASH_PCT}% (or to ≤1 °C/min) within ${CRASH_WINDOW_S} s after first crack; severity mild ≥25%, moderate ≥40%, steep ≥60%`,
        flick: `from peak bean-probe RoR to drop, on RoR smoothed over 15 s, any rebound of ≥${FLICK} °C/min above the lowest RoR since`,
      },
      peakBeanProbe: peakI >= 0 ? { value: r1(c.btRor![peakI]), t: Math.round(peakI * dt), mmss: mmss(peakI * dt) } : null,
      bt: sensorRor(c.btRor, dt, flickFrom, yellowing, fc, drop),
      ibts: sensorRor(c.ibtsRor, dt, flickFrom, yellowing, fc, drop),
    },
    weights: {
      greenG: green ?? null,
      roastedG: roasted ?? null,
      lossPct: green && roasted ? Math.round(((green - roasted) / green) * 1000) / 10 : null,
    },
    charge: {
      preheatC: r1(num(c.summary.preheatTemperature)),
      drumChargeC: r1(num(c.summary.drumChargeTemperature)),
      beanChargeC: r1(num(c.summary.beanChargeTemperature)),
    },
    controls: { changes: c.actions.length, byType },
  };
}

/** Downsampled curve as CSV, with event and control-change labels. */
export function curveTable(
  c: Curve,
  opts: { intervalS: number; fromS?: number; toS?: number; includeAfterDrop?: boolean; series?: string[] }
): string {
  const dt = c.intervalS;
  const series = opts.series ?? ["bt", "ibts", "bt_ror", "ibts_ror"];
  const btRor = c.btRor;
  const ibtsRor = c.ibtsRor;
  const cols: { name: string; data?: number[] }[] = [
    { name: "bt_c", data: series.includes("bt") ? c.bt : undefined },
    { name: "ibts_c", data: series.includes("ibts") ? c.ibts : undefined },
    { name: "bt_ror", data: series.includes("bt_ror") ? btRor : undefined },
    { name: "ibts_ror", data: series.includes("ibts_ror") ? ibtsRor : undefined },
  ].filter((x) => x.data);

  const len = Math.max(c.bt?.length ?? 0, c.ibts?.length ?? 0);
  const last = opts.includeAfterDrop ? len - 1 : c.dropIndex;
  const step = Math.max(1, Math.round(opts.intervalS / dt));
  const from = Math.max(0, Math.round((opts.fromS ?? 0) / dt));
  const to = Math.min(last, opts.toS !== undefined ? Math.round(opts.toS / dt) : last);

  // Grid rows, plus an exact final row (usually the drop) when it falls between grid points.
  const idxs: number[] = [];
  for (let i = Math.ceil(from / step) * step; i <= to; i += step) idxs.push(i);
  if (!idxs.length || idxs[idxs.length - 1] !== to) idxs.push(to);
  const nearest = (i: number) => {
    let best = idxs[0];
    for (const r of idxs) if (Math.abs(r - i) < Math.abs(best - i)) best = r;
    return best;
  };
  const inRange = (i: number) => i >= from - step / 2 && i <= to + step / 2;

  const eventAt = new Map<number, string>();
  const label = (i: number | undefined, name: string) => {
    if (i === undefined || !inRange(i)) return;
    const b = name === "drop" && i === to ? to : nearest(i);
    eventAt.set(b, eventAt.has(b) ? `${eventAt.get(b)}+${name}` : name);
  };
  label(c.idx.yellowing, "yellowing");
  label(c.idx.fcStart, "first_crack");
  label(c.idx.fcEnd, "fc_end");
  label(c.idx.scStart, "second_crack");
  label(c.dropIndex, "drop");

  const actionsAt = new Map<number, string[]>();
  for (const a of c.actions) {
    const i = a.second / dt;
    if (!inRange(i)) continue;
    const b = nearest(i);
    (actionsAt.get(b) ?? actionsAt.set(b, []).get(b)!).push(`${a.type}=${a.setting}`);
  }

  const rows = [["t", "mmss", ...cols.map((x) => x.name), "event", "controls"].join(",")];
  for (const i of idxs) {
    rows.push(
      [
        Math.round(i * dt),
        mmss(i * dt),
        ...cols.map((x) => {
          const v = x.data![i];
          return Number.isFinite(v) ? (Math.round(v * 10) / 10).toString() : "";
        }),
        eventAt.get(i) ?? "",
        (actionsAt.get(i) ?? []).join(" "),
      ].join(",")
    );
  }
  return rows.join("\n");
}

/** Describes a payload's shape without dumping it: scalars in full, arrays by length and a preview. */
export function inventory(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (Array.isArray(v)) {
      out[k] = {
        type: "array",
        length: v.length,
        first: v.slice(0, 3),
        ...(v.length > 3 ? { last: v.slice(-2) } : {}),
      };
    } else if (v && typeof v === "object") out[k] = { type: "object", keys: Object.keys(v).slice(0, 30) };
    else out[k] = v;
  }
  return out;
}
