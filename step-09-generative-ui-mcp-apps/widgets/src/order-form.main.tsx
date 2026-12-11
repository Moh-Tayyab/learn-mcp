import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./theme.css";
import { OrderFormApp } from "./OrderFormApp.js";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderFormApp />
  </StrictMode>,
);
