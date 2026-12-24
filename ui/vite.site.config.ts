import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The project's web page. It is not part of the app; .github/workflows/pages.yml publishes it.
export default defineConfig({ root: "site", base: "./", plugins: [react(), tailwindcss()], build: { outDir: "../site-dist", emptyOutDir: true } });
