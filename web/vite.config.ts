import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import { bundleAgents } from "./scripts/agent-assets.mjs";

// Ship the matching, credential-free installer alongside the UI. Its digest is
// embedded into the admin bundle so a command never executes a mutable branch.
const template = readFileSync(new URL("../packaging/install.sh", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const { files, installer } = bundleAgents(process.env.CULSE_AGENT_DIR, template);
const digest = createHash("sha256").update(installer).digest("hex");

export default defineConfig({
  define: {
    __INSTALL_SHA256__: JSON.stringify(digest),
    __AGENT_ARCHES__: JSON.stringify(files.map(f => f.arch))
  },
  plugins: [{
    name: "culse-installer",
    generateBundle() {
      for (const { fileName, source } of files) this.emitFile({ type: "asset", fileName, source });
      this.emitFile({ type: "asset", fileName: "assets/install-" + digest + ".txt", source: installer });
    }
  }],
  oxc: {
    jsx: { runtime: "automatic", importSource: "preact" }
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022"
  },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:28080",
      "/ws": { target: "ws://127.0.0.1:28080", ws: true }
    }
  }
});
