// RS Print's printers (21 Oct 2026): typed bed sizes (RP-03), the DIY printer's speeds (RP-09), Kobra 3's bed
import { describe, it, expect } from "vitest";
import { clampBed, PRINTERS, DIY_MOTION, bedOf } from "./printers.js";
import { printerSettings, printerKeys, applyPreset } from "three-slicer/settings";

describe("clampBed", () => {
  it("takes what was typed, within 20–1000 mm", () => {
    expect(clampBed("150", 200)).toBe(150);
    expect(clampBed("5000", 200)).toBe(1000);
    expect(clampBed("0", 200)).toBe(20);
    expect(clampBed("-50", 200)).toBe(20);
    expect(clampBed("120.55", 200)).toBe(120.6);
    expect(clampBed("110,5", 200)).toBe(110.5);
  });
  it("keeps the size it had when the field is empty or not a number", () => {
    expect(clampBed("", 180)).toBe(180);
    expect(clampBed("abc", 180)).toBe(180);
  });
});

const settingsOf = (id) => { const p = PRINTERS.find((x) => x.id === id); return { ...applyPreset({}, printerSettings(p.base) || {}, printerKeys), ...(p.override || {}) }; };

describe("printers", () => {
  it("the DIY printer prints no faster than 60 mm/s and travels at 100", () => {
    const s = settingsOf("rs-diy");
    for (const [k, v] of Object.entries(DIY_MOTION)) if (/_speed$/.test(k) && !/^travel_speed$/.test(k)) expect(Math.max(...v.map(Number)), k).toBeLessThanOrEqual(60);
    expect(s.sparse_infill_speed).toEqual([45]);
    expect(s.travel_speed).toEqual([100]);
    expect(s.machine_max_speed_x).toEqual([100, 100]);
    expect(bedOf(s)).toMatchObject({ w: 110, d: 120, h: 100 });
  });
  it("Anycubic Kobra 3 has the maker's 250 × 250 × 260 bed", () => {
    expect(bedOf(settingsOf("kobra-3"))).toMatchObject({ w: 250, d: 250, h: 260 });
  });
});
