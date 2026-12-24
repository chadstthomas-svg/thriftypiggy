import { MotionConfig } from "motion/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./app.css";
import App from "./App";
import Tray from "./Tray";

const tray = location.hash === "#tray";
// Without a graphics chip (remote desktop, virtual PC) the processor would redraw the drifting background all the time.
const still = !document.createElement("canvas").getContext("webgl", { failIfMajorPerformanceCaveat: true });
document.documentElement.classList.toggle("cb-still", still);
createRoot(document.getElementById("root")!).render(
  <StrictMode><MotionConfig reducedMotion={still ? "always" : "user"}>{tray ? <Tray /> : <App />}</MotionConfig></StrictMode>,
);
