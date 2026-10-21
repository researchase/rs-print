// The Strength test panel for RS Workshop, as one ES module the workshop imports when MAKE › Strength test is tapped
// (/learn/print/strength/strength.js). mount(host, {getMesh, onAskViolet, onClose}) → {retest(report?), refresh(), lighter(), unmount()}.
import { createRoot } from "react-dom/client";
import StrengthPanel from "./StrengthPanel.jsx";
import css from "./strength.css?inline";
import { parseStl } from "../lib/mesh.js";

export function mount(host, props) {
  if (!document.getElementById("rss-style")) {
    const st = document.createElement("style");
    st.id = "rss-style";
    st.textContent = css;
    document.head.appendChild(st);
  }
  const root = createRoot(host);
  // the workshop hands over its STL bytes; the panel works on a triangle soup
  const fromPage = props.getMesh;
  const getMesh = async () => { const m = await fromPage(); return m && m.bytes ? { name: m.name, positions: parseStl(m.bytes) } : m; };
  props = { ...props, getMesh };
  let token = 0, reloadTok = 0, lighterTok = 0, report = null;
  const render = () => root.render(<StrengthPanel {...props} retestToken={token} retestReport={report} reloadToken={reloadTok} lighterToken={lighterTok} />);
  render();
  return {
    // retest(report?): with the report Violet was asked about, exactly that test is repeated and compared with
    retest(rep) { token++; report = rep || null; render(); },
    refresh() { reloadTok++; render(); },
    lighter() { lighterTok++; render(); },
    unmount() { root.unmount(); },
  };
}
