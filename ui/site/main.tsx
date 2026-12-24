import { MotionConfig } from "motion/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./site.css";
import { Site } from "./Site";

// Without a graphics chip the drifting background would keep the processor busy.
const still = !document.createElement("canvas").getContext("webgl", { failIfMajorPerformanceCaveat: true });
document.documentElement.classList.toggle("cb-still", still);
createRoot(document.getElementById("root")!).render(<StrictMode><MotionConfig reducedMotion={still ? "always" : "user"}><Site /></MotionConfig></StrictMode>);
