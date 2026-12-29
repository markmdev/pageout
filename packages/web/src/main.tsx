import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/manrope/index.css";
import "./theme.css";
import { createRoot } from "react-dom/client";
import { MotionConfig } from "motion/react";
import { App } from "./App.tsx";
const root = document.createElement("div");
document.body.append(root);
createRoot(root).render(
  <MotionConfig reducedMotion="user">
    <App />
  </MotionConfig>,
);
