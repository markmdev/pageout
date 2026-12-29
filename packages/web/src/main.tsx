import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/manrope/index.css";
import "./styles.css";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
const root=document.createElement("div");
root.id="root";
document.body.append(root);
createRoot(root).render(<App />);
