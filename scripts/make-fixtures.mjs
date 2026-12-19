// Generates synthetic Roast World API responses for tests. Deterministic (seeded).
// The shapes copy real Aillio Bullet records: 2 Hz samples, an IBTS 25 °C placeholder at the
// start, control-change "second" values that are sample indices, and beanDerivative /
// ibtsDerivative RoR curves in °C/min with a little sample-to-sample jitter.
// Usage: node scripts/make-fixtures.mjs [outDir]   (default test/fixtures)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2] ?? join(import.meta.dirname, "..", "test", "fixtures");
mkdirSync(out, { recursive: true });

let seed = 42;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
const id = (n = 21) => Array.from({ length: n }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"[Math.floor(rand() * 64)]).join("");
const r2 = (v) => Math.round(v * 100) / 100;

const DT = 0.5;

function roast({ name, total, fc, chargeBt, tpBt, peakRor, rorAtFc, rorAtDrop, flickAt, actions }) {
  const n = Math.round(total / DT) + 1;
  const tp = 55;
  const ror = (t) => {
    if (t < tp) return 0;
    if (t < tp + 60) return (peakRor * (t - tp)) / 60;
    let r = t < fc ? peakRor + ((rorAtFc - peakRor) * (t - tp - 60)) / (fc - tp - 60) : rorAtFc + ((rorAtDrop - rorAtFc) * Math.sqrt((t - fc) / (total - fc)));
    if (flickAt && t > flickAt && t < flickAt + 25) r += 3.5 * Math.sin((Math.PI * (t - flickAt)) / 25);
    return r;
  };
  const bt = [];
  let temp = tpBt;
  for (let i = 0; i < n; i++) {
    const t = i * DT;
    if (t <= tp) bt.push(tpBt + (chargeBt - tpBt) * (1 - t / tp) ** 2);
    else {
      temp += (ror(t) * DT) / 60;
      bt.push(temp);
    }
  }
  const ibts = bt.map((b, i) => {
    const t = i * DT;
    if (t < 8) return i === 0 && name.includes("Rwanda") ? 224.87 : 25 + t * 0.002; // placeholder (one stale first reading)
    const eq = b + 12 + (4 * t) / total;
    return eq - (eq - 25) * Math.exp(-(t - 8) / 45);
  });
  const deriv = (a, i) => {
    const k = 10; // 5 s span
    const lo = Math.max(0, i - k);
    const hi = Math.min(a.length - 1, i + k);
    return ((a[hi] - a[lo]) / ((hi - lo) * DT)) * 60;
  };
  const fcIdx = Math.round(fc / DT);
  return {
    detail: {
      beanChargeTemperature: r2(chargeBt),
      drumChargeTemperature: r2(225 + rand() * 25),
      beanTemperature: bt.map(r2),
      ibtsTemperature: ibts.map(r2),
      beanDerivative: bt.map((_, i) => r2(deriv(bt, i) + 0.4 * gauss())),
      ibtsDerivative: ibts.map((_, i) => r2(deriv(ibts, i) + 0.3 * gauss())),
      differentialAirPressure: [],
      exhaustFanBlowerRpm: [],
      actions: actions.map(([type, sec, setting]) => ({ type, second: Math.round(sec / DT), setting })),
      indexYellowingStart: 0,
      indexFirstCrackStart: fcIdx,
      indexFirstCrackEnd: 0,
      indexSecondCrackStart: 0,
      indexSecondCrackEnd: 0,
    },
    fcTemp: r2(bt[fcIdx]),
    fcIbts: r2(ibts[fcIdx]),
  };
}

const beans = [
  { name: "Kenya Nyeri Example AA", country: "Kenya", process: "Washed", inStock: 1200 },
  { name: "Ethiopia Guji Example", country: "Ethiopia", process: "Natural", inStock: 930 },
  { name: "Colombia Huila Example", country: "Colombia", process: "", inStock: -374 },
  { name: "Rwanda Example Washing Station", country: "Rwanda", process: "Washed", inStock: 2400 },
  { name: "Costa Rica Typo Stock Example", country: "Costa Rica", process: "Honey", inStock: 453546 },
].map((b, i) => ({
  createdAt: ["Mar 30, 2024", "Jul 14, 2024", "Nov 09, 2024", "Feb 02, 2025", "Jun 06, 2025"][i],
  beanId: id(20),
  farm: "",
  varieties: [],
  tags: [],
  ...b,
}));

const now = Date.UTC(2026, 11, 15, 18, 0);
const day = 86_400_000;
const STD = [["Power", 3, 6], ["Blower", 3, 2], ["Drum", 3, 9], ["Power", 8, 9]];

// Three detailed roasts: a long gentle one with a steep crash, a short Kenya roast, and one with a flick after first crack.
const specs = [
  { name: "Rwanda Example", bean: 3, total: 621, fc: 543.5, chargeBt: 145, tpBt: 77, peakRor: 22, rorAtFc: 9.5, rorAtDrop: 1.8, green: 800, roasted: 0,
    actions: [...STD, ["Blower", 178, 3], ["Power", 266, 8], ["Power", 349, 7], ["Blower", 473, 4], ["Power", 487, 6], ["Blower", 535, 5], ["Power", 567, 5], ["Blower", 594, 7]] },
  { name: "Kenya Example", bean: 0, total: 417, fc: 334.5, chargeBt: 168, tpBt: 104, peakRor: 23, rorAtFc: 15, rorAtDrop: 6, green: 535, roasted: 0,
    actions: [...STD, ["Power", 133, 8], ["Blower", 134, 3], ["Blower", 179, 4], ["Power", 180, 7], ["Power", 258, 6], ["Blower", 263, 5]] },
  { name: "Ethiopia Example Flick", bean: 1, total: 449, fc: 365, chargeBt: 152, tpBt: 92, peakRor: 24, rorAtFc: 13, rorAtDrop: 6.5, flickAt: 395, green: 535, roasted: 455,
    actions: [...STD, ["Blower", 9, 3], ["Power", 152, 8], ["Power", 222, 7], ["Blower", 274, 4], ["Power", 317, 6], ["Power", 352, 5]] },
];

const list = [];
specs.forEach((s, i) => {
  const r = roast(s);
  const uid = id();
  const dateTime = now - i * 9 * day;
  const summary = {
    uid, roastName: s.name, dateTime, updatedAt: dateTime + 1_300_000, weightGreen: s.green, weightRoasted: s.roasted,
    totalRoastTime: s.total, preheatTemperature: 270, firstCrackTime: s.fc, firstCrackTemp: r.fcTemp, firstCrackIRTemp: r.fcIbts,
    serialNumber: 1000, deviceType: "bullet", beanId: beans[s.bean].beanId,
  };
  list.push(summary);
  writeFileSync(join(out, `roast-detail-${i + 1}.json`), JSON.stringify({ ...summary, ...r.detail }));
});

// Older summary-only roasts, including one with no name and some with no bean.
for (let i = 0; i < 9; i++) {
  const total = 420 + Math.round(rand() * 240);
  const fc = Math.round(total * (0.78 + rand() * 0.08) * 2) / 2;
  const green = [535, 600, 770, 800][i % 4];
  const dateTime = now - (40 + i * 70) * day;
  list.push({
    uid: id(), ...(i === 2 ? {} : { roastName: `${beans[i % 5].country} Example #${i + 1}` }), dateTime, updatedAt: dateTime + 1_200_000,
    weightGreen: green, weightRoasted: Math.round(green * (0.83 + rand() * 0.04)), totalRoastTime: total, preheatTemperature: 260 + (i % 3) * 5,
    firstCrackTime: fc, firstCrackTemp: r2(184 + rand() * 10), firstCrackIRTemp: r2(199 + rand() * 6), serialNumber: 1000, deviceType: "bullet",
    ...(i % 3 === 1 ? {} : { beanId: beans[i % 5].beanId }),
  });
}

const page = (data) => JSON.stringify({ page: 1, size: 100, total: data.length, totalPages: 1, data });
writeFileSync(join(out, "roasts-page1.json"), page(list));
writeFileSync(join(out, "beans-page1.json"), page(beans));
console.log(`wrote ${list.length} roasts (3 with curves) and ${beans.length} beans to ${out}`);
