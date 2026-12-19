// Analysis tests. Fixtures are synthetic (scripts/make-fixtures.mjs) but copy the quirks of real
// Aillio Bullet records returned by the Roast World API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { analyze, curveTable, normalize } from "../src/analysis.ts";

const fx = (f: string) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8"));
const list = fx("roasts-page1.json").data as Record<string, unknown>[];
const roasts = [1, 2, 3].map((n) => {
  const d = fx(`roast-detail-${n}.json`);
  return { d, s: list.find((r) => r.uid === d.uid)! };
});

test("Bullet roasts: 2 Hz sampling detected, sources agree", () => {
  for (const { d, s } of roasts) {
    const c = normalize(d, s);
    assert.equal(c.intervalS, 0.5, d.roastName);
    assert.deepEqual(c.warnings, [], d.roastName);
    assert.equal(c.dropIndex, c.bt!.length - 1);
  }
});

test("Bullet roasts: first crack time matches the summary", () => {
  for (const { d, s } of roasts) {
    const a = analyze(normalize(d, s));
    assert.ok(Math.abs(a.events.firstCrack!.t - (s.firstCrackTime as number)) <= 1, d.roastName);
    assert.ok(Math.abs(a.events.drop!.t - (s.totalRoastTime as number)) <= 1, d.roastName);
  }
});

test("Bullet roasts: IBTS 25 °C placeholder is blanked, turning point comes from bean probe", () => {
  for (const { d, s } of roasts) {
    const c = normalize(d, s);
    assert.ok(Number.isNaN(c.ibts![0]), "first IBTS sample masked");
    assert.ok(c.ibts!.every((v) => Number.isNaN(v) || v > 30), "no placeholder left");
    const a = analyze(c);
    assert.ok(a.events.turningPoint!.t >= 30 && a.events.turningPoint!.t <= 90, `${d.roastName} TP at ${a.events.turningPoint!.t}s`);
    assert.ok(a.events.turningPoint!.bt! < (d.beanChargeTemperature as number));
  }
});

test("Bullet roasts: control-change times are converted from sample index to seconds", () => {
  for (const { d, s } of roasts) {
    const c = normalize(d, s);
    assert.equal(c.actionTimeUnit, "samples");
    const last = c.actions[c.actions.length - 1].second;
    assert.ok(last <= (s.totalRoastTime as number), `${d.roastName}: last change at ${last}s`);
    assert.equal(last, (d.actions as { second: number }[]).at(-1)!.second / 2);
  }
});

test("Bullet roasts: phases add up, DTR in a sane range, missing roasted weight gives no loss", () => {
  for (const { d, s } of roasts) {
    const a = analyze(normalize(d, s));
    const { drying, maillard, development } = a.phases;
    assert.ok(drying && maillard && development);
    assert.ok(Math.abs(drying.pct + maillard.pct + development.pct - 100) < 0.5);
    assert.ok(a.developmentTimeRatioPct! > 5 && a.developmentTimeRatioPct! < 30);
    assert.match(a.events.yellowing!.estimated!, /estimated/);
    if (s.weightRoasted === 0) assert.equal(a.weights.lossPct, null, "weightRoasted 0 means not logged");
  }
});

test("Bullet roasts: RoR uses Roast World's own derivative; jitter is not a flick, a real rebound is", () => {
  const [gentle, short, flick] = roasts.map(({ d, s }) => analyze(normalize(d, s)));
  for (const a of [gentle, short, flick]) {
    assert.match(a.ror.source, /Roast World's own RoR/);
    assert.ok(a.ror.peakBeanProbe!.value! > 15 && a.ror.peakBeanProbe!.value! < 35);
  }
  assert.equal(gentle.ror.bt!.flicks.length, 0, "sample jitter alone");
  assert.equal(short.ror.bt!.flicks.length, 0, "sample jitter alone");
  assert.equal(flick.ror.bt!.flicks.length, 1, "the rebound built into roast 3");
  const t = flick.ror.bt!.flicks[0].t;
  assert.ok(t > 395 && t < 425, `flick at ${t}s`);
});

test("Bullet roasts: crash severity", () => {
  const [gentle, short] = roasts.map(({ d, s }) => analyze(normalize(d, s)));
  assert.equal(gentle.ror.bt!.crash!.severity, "steep");
  assert.equal(short.ror.bt!.crash!.severity, "moderate");
  assert.ok(short.ror.bt!.crash!.from! > short.ror.bt!.crash!.to!);
});

test("Bullet roasts: weight loss when roasted weight is logged", () => {
  const { d, s } = roasts[2];
  assert.equal(analyze(normalize(d, s)).weights.lossPct, 15);
});

test("curve table: header, events and control labels", () => {
  const { d, s } = roasts[1];
  const csv = curveTable(normalize(d, s), { intervalS: 30 });
  const lines = csv.split("\n");
  assert.equal(lines[0], "t,mmss,bt_c,ibts_c,bt_ror,ibts_ror,event,controls");
  assert.ok(lines.some((l) => l.includes("first_crack")));
  assert.ok(lines.some((l) => l.includes("drop")));
  assert.ok(lines.some((l) => l.includes("Power=")));
  assert.ok(lines.length < 20, "a 7 min roast at 30 s is about 15 rows");
});

test("synthetic 1 Hz roast without derivatives: computed RoR, explicit yellowing, actions in seconds", () => {
  const n = 600;
  const bt = Array.from({ length: n + 1 }, (_, i) => (i < 60 ? 150 - i : 90 + (i - 60) * (10 / 60)));
  const d = {
    beanTemperature: bt,
    indexYellowingStart: 300,
    indexFirstCrackStart: 480,
    actions: [
      { type: "Power", second: 5, setting: 9 },
      { type: "Power", second: 700, setting: 6 },
    ],
  };
  const c = normalize(d, { totalRoastTime: n, firstCrackTime: 480, weightGreen: 500, weightRoasted: 425 });
  assert.equal(c.intervalS, 1);
  assert.equal(c.actionTimeUnit, "seconds", "700 cannot be a sample index in a 601-sample curve");
  const a = analyze(c);
  assert.match(a.ror.source, /computed/);
  assert.ok(Math.abs(a.ror.bt!.atFirstCrack! - 10) < 0.5, `RoR ${a.ror.bt!.atFirstCrack}`);
  assert.equal(a.events.yellowing!.estimated, undefined);
  assert.equal(a.phases.development!.s, 120);
  assert.equal(a.developmentTimeRatioPct, 20);
  assert.equal(a.weights.lossPct, 15);
  assert.equal(a.ror.ibts, null);
});

test("interval disagreement produces a warning", () => {
  const d = { beanTemperature: Array.from({ length: 1201 }, (_, i) => 100 + i / 10), indexFirstCrackStart: 1000 };
  // FC timing says 0.5 s, structure says 0.25 s: both standard, so FC (higher priority) wins.
  const c = normalize(d, { totalRoastTime: 300, firstCrackTime: 500 });
  assert.equal(c.intervalS, 0.5);
  assert.equal(c.warnings.length, 1);
  // FC timing gives an odd 0.327 s, structure gives a standard 0.5 s: structure wins.
  const e = normalize({ beanTemperature: Array.from({ length: 1243 }, (_, i) => 100 + i / 20), indexFirstCrackStart: 1087 }, { totalRoastTime: 621, firstCrackTime: 355 });
  assert.equal(e.intervalS, 0.5);
  assert.match(e.warnings[0], /check event times/);
});

test("a record without curves gives a clear error", () => {
  assert.throws(() => normalize({ uid: "x" }), /no temperature curve/);
});
