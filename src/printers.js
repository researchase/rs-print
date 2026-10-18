// The printers RS Print offers. Filament (FDM) machines come from three-slicer's OrcaSlicer catalog (`base` is the
// catalog profile, `override` our changes); resin (mSLA) machines from its SLA catalog, with Anycubic screens taken
// from src/lib/anycubic.js so the masks come out at the printer's own pixel grid. "Other" takes a typed bed size.
export const PRINTERS = [
  { id: "rs-diy", tech: "fdm", name: "Reasoning School DIY printer", note: "110 × 120 mm bed · no heated bed, so PLA",
    base: "Creality Ender-3 V3 SE 0.4 nozzle",
    override: { printable_area: [[0, 0], [110, 0], [110, 120], [0, 120]], printable_height: 100, gcode_flavor: "marlin" } },
  { id: "a1-mini", tech: "fdm", name: "Bambu Lab A1 mini", base: "Bambu Lab A1 mini 0.4 nozzle" },
  { id: "prusa-core-one", tech: "fdm", name: "Prusa CORE One", base: "Prusa CORE One 0.4 nozzle" },
  { id: "ender-3-v3-se", tech: "fdm", name: "Creality Ender-3 V3 SE", base: "Creality Ender-3 V3 SE 0.4 nozzle" },
  { id: "kobra-3", tech: "fdm", name: "Anycubic Kobra 3", base: "Anycubic Kobra 3 0.4 nozzle" },
  { id: "custom-fdm", tech: "fdm", name: "Another filament printer", note: "Type your bed size", custom: true,
    base: "Creality Ender-3 V3 SE 0.4 nozzle" },

  { id: "photon-mono-2", tech: "sla", name: "Anycubic Photon Mono 2", note: "Reasoning School's resin printer · .pm3n",
    base: "Anycubic Photon Mono", anycubic: "photon-mono-2" },
  { id: "photon-mono-4", tech: "sla", name: "Anycubic Photon Mono 4", note: ".pm4n", base: "Anycubic Photon Mono", anycubic: "photon-mono-4" },
  { id: "photon-mono-x-6ks", tech: "sla", name: "Anycubic Photon Mono X 6Ks", note: ".px6s", base: "Anycubic Photon Mono X 6K", anycubic: "photon-mono-x-6ks" },
  { id: "photon-mono-m5s", tech: "sla", name: "Anycubic Photon Mono M5s", note: ".pm5s", base: "Anycubic Photon Mono X 6K", anycubic: "photon-mono-m5s" },
  { id: "prusa-sl1s", tech: "sla", name: "Prusa SL1S Speed", note: ".sl1 file", base: "Original Prusa SL1S SPEED" },
  { id: "custom-sla", tech: "sla", name: "Another resin printer", note: "Type your bed size", custom: true,
    base: "Anycubic Photon Mono" },
];

/** The bed in mm from a settings map: {w, d, h}. */
export function bedOf(settings) {
  if (settings.printer_technology === "SLA") {
    return { w: +settings.display_width || 120, d: +settings.display_height || 68, h: +settings.max_print_height || +settings.printable_height || 150 };
  }
  const pts = (settings.printable_area || []).map((p) => (typeof p === "string" ? p.split("x").map(Number) : p));
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return { w: Math.max(...xs) - Math.min(...xs) || 220, d: Math.max(...ys) - Math.min(...ys) || 220, h: +settings.printable_height || 250 };
}
