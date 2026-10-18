import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { zipSync, strToU8 } from "fflate";
import {
  ANYCUBIC_PRINTERS, printerById, slicerSettings, sl1ToAnycubic, parseAnycubic, writeAnycubic,
  encodePW0, decodePW0, quantize, portraitToLandscape, exposureFor,
} from "./anycubic.js";
import { decodePng, encodeGrayPng } from "./png.js";

const MONO2 = printerById("photon-mono-2");
// Same machine, reduced grid, so whole-file tests stay fast (pixel size kept — only the display shrinks).
const small = (p, rx = 320, ry = 200) => ({
  ...p, id: p.id + "-test", resolution: [rx, ry],
  display: { w: (rx * p.pixelUm[0]) / 1000, h: (ry * p.pixelUm[1]) / 1000 },
});

// three-slicer's sl1_write: config.ini keys, sorted, "key = value"; masks "<jobDir><5 digits>.png"; a sidecar.
function configIni(o) {
  return Object.keys(o).sort().map((k) => `${k} = ${o[k]}`).join("\n") + "\n";
}
function makeSl1(masks, w, h, cfg = {}) {
  const config = {
    action: "print", jobDir: "plate", expTime: 2.5, expTimeFirst: 25, expUserProfile: 0, fileCreationTimestamp: "",
    hollow: 0, layerHeight: 0.05, materialName: "Test resin", numFade: 10, numFast: masks.length, numSlow: 0,
    printProfile: "", printTime: "1234.000000", printerModel: "PM3N", printerProfile: "", printerVariant: "default",
    prusaSlicerVersion: "three-slicer", usedMaterial: "3.500000", ...cfg,
  };
  const files = { "config.ini": strToU8(configIni(config)), "Metadata/threeslicer_roles.bin": new Uint8Array([84, 83, 82, 49, 0, 0, 0, 0]) };
  masks.forEach((m, i) => { files[`plate${String(i).padStart(5, "0")}.png`] = [encodeGrayPng(m, w, h, { filter: i % 5 }), { level: 0 }]; });
  return zipSync(files);
}

// masks: a shrinking disc, a rectangle with an anti-aliased (grey) edge, a hole
function testMasks(w, h, n = 6) {
  const out = [];
  for (let l = 0; l < n; l++) {
    const m = new Uint8Array(w * h);
    const cx = w * 0.35, cy = h * 0.5, r = Math.min(w, h) * (0.3 - l * 0.02);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d < r && d > r * 0.3) m[y * w + x] = 255;
      if (x > w * 0.7 && x < w * 0.9 && y > h * 0.2 && y < h * 0.4 + l) m[y * w + x] = 255;
      if (x === Math.floor(w * 0.7) && y > h * 0.2 && y < h * 0.4) m[y * w + x] = 128 + l * 16;   // grey edge
    }
    out.push(m);
  }
  return out;
}

describe("png decoder", () => {
  it("decodes 8-bit grey with every filter type 0–4", () => {
    const w = 37, h = 23, g = new Uint8Array(w * h);
    for (let i = 0; i < g.length; i++) g[i] = (i * 7919 + (i >> 3) * 31) & 0xff;
    for (const filter of [0, 1, 2, 3, 4, (y) => y % 5]) {
      const img = decodePng(encodeGrayPng(g, w, h, { filter }));
      expect(img.width).toBe(w);
      expect(img.height).toBe(h);
      expect(Buffer.from(img.gray).equals(Buffer.from(g))).toBe(true);
    }
  });
});

describe("PW0 run-length encoding", () => {
  const rt = (px) => decodePW0(encodePW0(px), px.length);
  it("all black and all white", () => {
    const n = 4096 * 3 + 7;
    const black = new Uint8Array(n), white = new Uint8Array(n).fill(255);
    expect(rt(black)).toEqual(black);
    expect(rt(white)).toEqual(white);
    // 12295 = 3 full 4095 runs + remainder 10
    expect([...encodePW0(white)]).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xf0, 10]);
    expect([...encodePW0(black)]).toEqual([0x0f, 0xff, 0x0f, 0xff, 0x0f, 0xff, 0x00, 10]);
  });
  it("exact codes for short runs", () => {
    expect([...encodePW0(new Uint8Array(5).fill(255))]).toEqual([0xf0, 0x05]);
    expect([...encodePW0(new Uint8Array(4095))]).toEqual([0x0f, 0xff]);
    expect([...encodePW0(new Uint8Array(4096))]).toEqual([0x0f, 0xff, 0x00, 0x01]);
    expect([...encodePW0(new Uint8Array(20).fill(0x80))]).toEqual([0x8f, 0x85]);       // grey runs max 15
    expect([...encodePW0(Uint8Array.from([0x0f, 0x0f, 0xf0, 0xff]))]).toEqual([0x00, 0x02, 0xf0, 0x02]);   // 4-bit cut
  });
  it("grey edges and alternating pixels decode to the 4-bit levels", () => {
    const px = new Uint8Array(70000);
    for (let i = 0; i < px.length; i++) px[i] = i % 3 === 0 ? (i * 37) & 0xff : i < 30000 ? 255 : 0;
    const back = rt(px);
    for (let i = 0; i < px.length; i++) if (back[i] !== quantize(px[i])) throw new Error(`pixel ${i}: ${px[i]} → ${back[i]}`);
    // a long grey ramp: every level 1..14, runs of 40 (> 15)
    const ramp = new Uint8Array(14 * 40);
    for (let i = 0; i < ramp.length; i++) ramp[i] = ((i / 40) | 0) * 16 + 16 + 3;
    expect(rt(ramp)).toEqual(ramp.map(quantize));
  });
  it("rejects data that overruns or stops short", () => {
    expect(() => decodePW0(Uint8Array.from([0xf0, 10]), 5)).toThrow(/ran off/);
    expect(() => decodePW0(Uint8Array.from([0xf0, 3]), 5)).toThrow(/short/);
  });
});

describe("slicerSettings", () => {
  it("puts the masks on the printer grid, landscape, mirrored as Anycubic's LCD needs", () => {
    const s = slicerSettings(MONO2);
    expect(s).toMatchObject({ display_pixels_x: 4096, display_pixels_y: 2560, display_width: 143.36, display_height: 89.1,
      display_orientation: "landscape", display_mirror_x: true, display_mirror_y: true });
    // three-slicer sl1_write's mapping (copied): a point at +X,+Y must land left of centre and in the top half,
    // i.e. image column = −X, row 0 = +Y — what the real CHITUBOX Mono 2 files show (MODEL box vs. lit pixels).
    const W = s.display_width, H = s.display_height, ix = s.display_pixels_x / W, iy = s.display_pixels_y / H;
    const col = (x) => (s.display_mirror_x !== false ? W / 2 - x : x + W / 2) * ix;
    const row = (y) => (s.display_mirror_y === true ? H / 2 - y : y + H / 2) * iy;
    expect(col(30)).toBeLessThan(2048);
    expect(row(20)).toBeLessThan(1280);
  });
  it("every printer has a sane grid", () => {
    for (const p of ANYCUBIC_PRINTERS) {
      expect(Math.abs((p.resolution[0] * p.pixelUm[0]) / 1000 - p.display.w)).toBeLessThan(0.05);
      expect(Math.abs((p.resolution[1] * p.pixelUm[1]) / 1000 - p.display.h)).toBeLessThan(0.05);
    }
    expect(ANYCUBIC_PRINTERS[0].id).toBe("photon-mono-2");
  });
});

describe("sl1ToAnycubic → parseAnycubic round trip", () => {
  it("Photon Mono 2 file layout, reduced grid: every pixel and header number", () => {
    const P = small(MONO2);
    const [w, h] = P.resolution;
    const masks = testMasks(w, h, 8);
    const out = sl1ToAnycubic(makeSl1(masks, w, h), P);
    expect(out.filename).toBe("plate.pm3n");
    expect(out.warnings).toEqual([]);
    const a = parseAnycubic(out.bytes);
    expect(a.mark).toMatchObject({ name: "ANYCUBIC", version: 517, numberOfTables: 11, header: 64, preview: 176, preview2: 0 });
    expect(a.header).toMatchObject({ tableLength: 96, pixelSizeUm: 35, exposure: 2.5, bottomExposure: 25, bottomLayers: 5,
      transitionLayers: 10, lightOff: 1, liftHeight: 2, liftSpeed: 1, retractSpeed: 5, antiAliasing: 1, resolutionX: w,
      resolutionY: h, perLayerSettings: 0, printTime: 1234, advancedMode: 1, currency: "$" });
    expect(a.header.layerHeight).toBeCloseTo(0.05, 7);
    expect(a.header.volumeMl).toBeCloseTo(3.5, 5);
    expect(a.preview).toMatchObject({ tableLength: 12 + 224 * 168 * 2, width: 224, height: 168, mark: "*" });
    expect(a.colorTable).toEqual({ useFullGreyscale: 0, greyMaxCount: 0, grey: [] });
    expect(a.extra).toMatchObject({ tableLength: 24, liftCount: 2, liftHeight: 2, liftSpeed: 1, liftHeight2: 4, liftSpeed2: 4, retractSpeed: 5, retractSpeed2: 2 });
    expect(a.machine).toMatchObject({ tableLength: 224, name: "AnyCubic Photon Mono 2", imageFormat: "pw0Img", maxAA: 8,
      propertyFields: 7, machineZ: 165, maxFileVersion: 517, background: 6506241, pixelWidthUm: 35, displayCount: 1,
      resolutionX: w, resolutionY: h });
    expect(a.software).toMatchObject({ name: "RS Print", tableLength: 128 });
    expect(a.model.tableName).toBe("Model");
    expect(a.layers).toHaveLength(masks.length);
    expect(a.subImgs.count).toBe(masks.length);
    let addr = a.mark.layerImage;
    a.layers.forEach((L, i) => {
      const want = masks[i].map((v) => (v >= 128 ? 255 : 0));
      expect(Buffer.from(L.pixels).equals(Buffer.from(want))).toBe(true);
      expect(L.address).toBe(addr);
      addr += L.length;
      expect(L.nonZero).toBe(want.filter((v) => v).length);
      expect(L.liftSpeed).toBe(60);                              // mm/min in the layer table
      expect(L.exposure).toBeCloseTo(exposureFor(i, { bottomLayers: 5, transitionLayers: 10, bottomExposure: 25, exposure: 2.5 }), 5);
      expect(a.subImgs.entries[i]).toEqual({ address: L.address, length: L.length, nonZero: L.nonZero });
    });
    expect(addr).toBe(out.bytes.length);
    expect(a.layers.at(-1).z).toBeCloseTo(0.4, 5);
  });

  it("full Photon Mono 2 resolution (4096×2560), a few layers", () => {
    const [w, h] = MONO2.resolution;
    const masks = testMasks(w, h, 3);
    const out = sl1ToAnycubic(makeSl1(masks, w, h, { expTime: 3, expTimeFirst: 30, numFade: 4, layerHeight: 0.03 }), "photon-mono-2",
      { name: "gear", bottomLayers: 2 });
    expect(out.filename).toBe("gear.pm3n");
    const a = parseAnycubic(out.bytes);
    expect(a.header).toMatchObject({ resolutionX: 4096, resolutionY: 2560, exposure: 3, bottomExposure: 30, bottomLayers: 2, transitionLayers: 4 });
    expect(a.header.layerHeight).toBeCloseTo(0.03, 7);
    a.layers.forEach((L, i) => expect(Buffer.from(L.pixels).equals(Buffer.from(masks[i].map((v) => (v >= 128 ? 255 : 0))))).toBe(true));
    // MODEL box: scene frame (column = −X, row = −Y). The disc+rectangle span most of the screen width.
    expect(a.model.minX).toBeLessThan(0);
    expect(a.model.maxX).toBeGreaterThan(0);
  });

  it("keepGrey passes anti-aliased edges through as 4-bit levels", () => {
    const P = small(MONO2, 64, 40);
    const masks = testMasks(64, 40, 3);
    const a = parseAnycubic(sl1ToAnycubic(makeSl1(masks, 64, 40), P, { keepGrey: true }).bytes);
    a.layers.forEach((L, i) => expect(L.pixels).toEqual(masks[i].map(quantize)));
  });

  it("turns a portrait slice (three-slicer default raster) to the landscape grid", () => {
    const P = small(MONO2, 48, 30);
    const land = testMasks(48, 30, 2).map((m) => m.map((v) => (v >= 128 ? 255 : 0)));
    // inverse of portraitToLandscape: P[r][c] = L[H-1-c][r], portrait is 30 wide × 48 tall
    const portrait = land.map((L) => { const o = new Uint8Array(30 * 48); for (let r = 0; r < 48; r++) for (let c = 0; c < 30; c++) o[r * 30 + c] = L[(30 - 1 - c) * 48 + r]; return o; });
    expect(portraitToLandscape(portrait[0], 30, 48)).toEqual(land[0]);
    const out = sl1ToAnycubic(makeSl1(portrait, 30, 48), P);
    expect(out.warnings[0]).toMatch(/sideways/);
    parseAnycubic(out.bytes).layers.forEach((L, i) => expect(L.pixels).toEqual(land[i]));
  });

  it("redraws a slice made for another screen size, by millimetres", () => {
    const P = small(MONO2, 100, 60);                     // 3.5 × 2.088 mm
    const src = new Uint8Array(200 * 120);               // same area at half the pixel pitch
    for (let y = 40; y < 80; y++) for (let x = 60; x < 140; x++) src[y * 200 + x] = 255;
    const out = sl1ToAnycubic(makeSl1([src], 200, 120), P, { sourceDisplay: { w: P.display.w, h: P.display.h } });
    const L = parseAnycubic(out.bytes).layers[0];
    expect(L.nonZero).toBe(40 * 20);
    expect(L.pixels[30 * 100 + 50]).toBe(255);
    expect(L.pixels[5 * 100 + 5]).toBe(0);
    expect(() => sl1ToAnycubic(makeSl1([src], 200, 120), P, { resample: false })).toThrow(/Slice again/);
  });

  it("v518 (Photon Mono M5s): PREVIEW2 and SUBIMGS, parses back", () => {
    const P = small(printerById("photon-mono-m5s"), 240, 100);
    const masks = testMasks(240, 100, 4);
    const out = sl1ToAnycubic(makeSl1(masks, 240, 100), P);
    expect(out.filename).toBe("plate.pm5s");
    const a = parseAnycubic(out.bytes);
    expect(a.mark.version).toBe(518);
    expect(a.preview2).toMatchObject({ tableName: "PREVIEW2", width: 320, height: 190, color1: 4293, tableLength: 28 + 320 * 190 * 2 });
    expect(a.machine).toMatchObject({ propertyFields: 15, maxFileVersion: 518 });
    expect(a.mark.layerImage).toBe(a.mark.preview2 + 28 + 320 * 190 * 2);
    a.layers.forEach((L, i) => expect(L.pixels).toEqual(masks[i].map((v) => (v >= 128 ? 255 : 0))));
  });
});

// Real Photon Mono 2 files sliced by CHITUBOX 2.x (v517), copied to the scratch folder — skipped where absent.
const REAL = [
  "/mnt/nvme1tb/rs-workshop/print/scratch/anycubic/small_parts.pm3n",
  "/mnt/nvme1tb/rs-workshop/print/scratch/anycubic/test_print.pm3n",
];
describe.each(REAL)("real CHITUBOX file %s", (path) => {
  it.skipIf(!existsSync(path))("parses, and our writer rebuilds it byte for byte", () => {
    const b = new Uint8Array(readFileSync(path));
    const a = parseAnycubic(b);
    expect(a.mark).toMatchObject({ version: 517, numberOfTables: 11, header: 64 });
    expect(a.machine).toMatchObject({ name: "AnyCubic Photon Mono 2", resolutionX: 4096, resolutionY: 2560, pixelWidthUm: 35, maxAA: 8, propertyFields: 7 });
    expect(a.machine.displayWidth).toBeCloseTo(MONO2.display.w, 4);
    expect(a.machine.displayHeight).toBeCloseTo(MONO2.display.h, 4);
    expect(a.machine.pixelHeightUm).toBeCloseTo(MONO2.pixelUm[1], 5);
    const H = a.header, E = a.extra;
    const settings = {
      layerHeight: H.layerHeight, exposure: H.exposure, bottomExposure: H.bottomExposure, bottomLayers: H.bottomLayers,
      transitionLayers: H.transitionLayers, lightOff: H.lightOff, volumeMl: H.volumeMl, weightG: H.weightG, price: H.price,
      printTime: H.printTime, grey: H.grey, blurLevel: H.blurLevel, resinType: H.resinType,
      liftHeight: E.liftHeight, liftSpeed: E.liftSpeed, liftHeight2: E.liftHeight2, liftSpeed2: E.liftSpeed2,
      retractSpeed: E.retractSpeed, retractSpeed2: E.retractSpeed2,
      preview: a.preview, model: a.model, supportDensity: a.model.supportDensity, software: a.software,
    };
    // with the file's own per-layer heights: identical bytes
    const same = writeAnycubic(MONO2, a.layers.map((L) => ({ pixels: L.pixels, height: L.height })), settings);
    expect(same.length).toBe(b.length);
    expect(Buffer.from(same).equals(Buffer.from(b))).toBe(true);
    // with our own layer table (exposure ramp + heights): only a few last-digit float differences in layer heights
    const ours = writeAnycubic(MONO2, a.layers.map((L) => ({ pixels: L.pixels })), settings);
    let diff = 0;
    for (let i = 0; i < b.length; i++) if (ours[i] !== b[i]) {
      diff++;
      const off = i - a.mark.layerDef - 20;
      expect(off >= 0 && off % 32 >= 20 && off % 32 < 24).toBe(true);    // LayerHeight field only
    }
    expect(diff).toBeLessThan(12);
  });
});
