// The printers RS Print offers. Filament (FDM) machines come from three-slicer's OrcaSlicer catalog (`base` is the
// catalog profile, `override` our changes); resin (mSLA) machines from its SLA catalog, with Anycubic screens taken
// from src/lib/anycubic.js so the masks come out at the printer's own pixel grid. "Other" takes a typed bed size.
// Start and end G-code that keep every move on a w × d bed: a prime line along the left edge and the print
// presented at the back-left corner. The catalog base printer's own code purges and parks for its bigger bed
// (the Ender-3 V3 SE draws its line at Y 145 and presents at Y 220), so the DIY and "other" printers use this.
export function bedGcode(w, d) {
  const y0 = Math.min(10, d * 0.1), y1 = Math.max(y0, Math.min(100, d - 10)), x = Math.min(3, w / 2);
  const f = (v) => +v.toFixed(1);
  return {
    machine_start_gcode: [
      "G90 ;absolute moves", "M82 ;absolute extrusion for the prime line",
      "M104 S[nozzle_temperature_initial_layer] ;heat the nozzle", "G28 ;home", "G92 E0", "G1 Z2.0 F3000",
      `G1 X${f(x)} Y${f(y0)} Z0.28 F3000 ;start of the prime line`, "M109 S[nozzle_temperature_initial_layer] ;wait for the nozzle",
      `G1 X${f(x)} Y${f(y1)} Z0.28 F1200 E8 ;prime line along the left edge`, `G1 X${f(x + 0.5)} Y${f(y1)} F3000`,
      `G1 X${f(x + 0.5)} Y${f(y0)} Z0.28 F1200 E16`, "G92 E0", "G1 Z2.0 F3000",
    ].join("\n"),
    machine_end_gcode: [
      "G91 ;relative moves", "G1 E-2 F2700 ;pull the filament back a little", "G90 ;absolute moves",
      "G1 Z{min(max_layer_z + 10, printable_height)} F2400 ;lift, never past the top",
      `G1 X0 Y${f(d - 5)} F3000 ;present the print`, "M106 S0 ;fan off", "M104 S0 ;nozzle off", "M140 S0 ;bed off",
      "M84 X Y E ;motors off but Z",
    ].join("\n"),
  };
}

export const PRINTERS = [
  { id: "rs-diy", tech: "fdm", name: "Reasoning School DIY printer", note: "110 × 120 mm bed · no heated bed, so PLA",
    base: "Creality Ender-3 V3 SE 0.4 nozzle",
    override: { printable_area: [[0, 0], [110, 0], [110, 120], [0, 120]], printable_height: 100, gcode_flavor: "marlin",
      ...bedGcode(110, 120) } },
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
