// Plain Vite config (replaces @lovable.dev/vite-tanstack-config).
// Deploy target is chosen with NITRO_PRESET: "cloudflare-module" (default, Cloudflare Workers),
// "vercel", or "node-server". See README → Deployment.
import { defineConfig, loadEnv } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import tsConfigPaths from "vite-tsconfig-paths";
import { nitro } from "nitro/vite";

export default defineConfig(({ mode, command }) => {
  // Make server-only variables from .env available as process.env during `vite dev`.
  const env = loadEnv(mode, process.cwd(), "");
  for (const [k, v] of Object.entries(env)) if (process.env[k] === undefined) process.env[k] = v;

  return {
    server: { port: 8080 },
    resolve: { dedupe: ["react", "react-dom", "@tanstack/react-router", "@tanstack/react-start"] },
    plugins: [
      tsConfigPaths({ projects: ["./tsconfig.json"] }),
      tailwindcss(),
      tanstackStart({ server: { entry: "server" } }),
      ...(command === "build" ? [nitro({ preset: process.env["NITRO_PRESET"] || "cloudflare-module" })] : []),
      viteReact(),
    ],
  };
});
