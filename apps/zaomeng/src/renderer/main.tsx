import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import "./zaomeng.css";

const root = document.getElementById("root");
if (!root) {
  throw new Error("zaomeng renderer root element missing");
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
