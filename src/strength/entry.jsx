// The Strength test panel for RS Workshop, as one ES module the workshop imports when MAKE › Strength test is tapped
// (/learn/print/strength/strength.js). mount(host, {getMesh, onAskViolet, onClose}) → {retest(), unmount()}.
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
  let token = 0;
  const render = () => root.render(<StrengthPanel {...props} retestToken={token} />);
  render();
  return {
    retest() { token++; render(); },
    unmount() { root.unmount(); },
  };
}
