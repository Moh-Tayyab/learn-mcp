import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./theme.css";
import { TaskStatusApp } from "./TaskStatusApp.js";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatusApp />
  </StrictMode>,
);
