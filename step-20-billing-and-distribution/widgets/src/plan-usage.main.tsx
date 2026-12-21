import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./theme.css";
import { PlanUsageApp } from "./PlanUsageApp.js";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanUsageApp />
  </StrictMode>,
);
