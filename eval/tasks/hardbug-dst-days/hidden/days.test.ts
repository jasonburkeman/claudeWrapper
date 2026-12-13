import { test } from "node:test";
import assert from "node:assert/strict";
import { localDay, spendPerDay } from "../src/days.ts";

// New York, 2026: EDT (-240) from 2026-03-08 07:00Z until 2026-11-01 06:00Z, EST (-300) otherwise.
const DST_START = Date.parse("2026-03-08T07:00:00Z");
const DST_END = Date.parse("2026-11-01T06:00:00Z");
const ny = (ms: number) => (ms >= DST_START && ms < DST_END ? -240 : -300);
const at = (iso: string) => Date.parse(iso);

test("every day appears once across the November change", () => {
  const now = at("2026-11-03T04:30:00Z"); // Nov 2, 23:30 EST
  const days = spendPerDay([], ny, 5, now).map((d) => d.day);
  assert.deepEqual(days, ["2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"]);
});

test("no day is skipped across the March change", () => {
  const now = at("2026-03-09T04:30:00Z"); // Mar 9, 00:30 EDT
  const days = spendPerDay([], ny, 4, now).map((d) => d.day);
  assert.deepEqual(days, ["2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09"]);
});

test("an older turn lands on its own local day, using the offset in force then", () => {
  // July 10, 23:30 EDT = July 11 03:30Z. Checked in winter, so "now"'s offset is -300.
  assert.equal(localDay(at("2026-07-11T03:30:00Z"), ny), "2026-07-10");
  // Jan 5, 23:30 EST = Jan 6 04:30Z.
  assert.equal(localDay(at("2026-01-06T04:30:00Z"), ny), "2026-01-05");
});

test("spend is added to the right day around midnight", () => {
  const now = at("2026-12-01T17:00:00Z");
  const turns = [
    { atMs: at("2026-11-29T04:59:00Z"), usd: 1 }, // Nov 28 23:59 EST
    { atMs: at("2026-11-29T05:01:00Z"), usd: 2 }, // Nov 29 00:01 EST
    { atMs: at("2026-12-01T16:00:00Z"), usd: 4 },
  ];
  const days = spendPerDay(turns, ny, 4, now);
  assert.deepEqual(days.map((d) => [d.day, d.usd]), [["2026-11-28", 1], ["2026-11-29", 2], ["2026-11-30", 0], ["2026-12-01", 4]]);
});

test("summer turns checked in summer still work", () => {
  const now = at("2026-07-15T12:00:00Z");
  const days = spendPerDay([{ atMs: at("2026-07-15T03:00:00Z"), usd: 3 }], ny, 2, now); // Jul 14 23:00 EDT
  assert.deepEqual(days.map((d) => [d.day, d.usd]), [["2026-07-14", 3], ["2026-07-15", 0]]);
});
