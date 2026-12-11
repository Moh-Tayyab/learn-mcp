import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./theme.css";
import { SalesChartApp } from "./SalesChartApp.js";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChartApp />
  </StrictMode>,
);
