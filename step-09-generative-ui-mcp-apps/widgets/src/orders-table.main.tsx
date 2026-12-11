import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./theme.css";
import { OrdersTableApp } from "./OrdersTableApp.js";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTableApp />
  </StrictMode>,
);
