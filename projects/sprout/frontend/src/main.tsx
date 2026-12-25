import React from "react";
import { createRoot } from "react-dom/client";
import SproutApp from "./SproutApp";
import { registerSproutTools } from "./webmcp";
import "./sprout.css";
import "./theme/surfaces.css";

const unregister = registerSproutTools();
const hot = (import.meta as ImportMeta & { hot?: { dispose: (cb: () => void) => void } }).hot;
if (hot) hot.dispose(unregister);

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<SproutApp />);
}
