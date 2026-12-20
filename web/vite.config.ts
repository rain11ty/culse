import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// Ship the matching, credential-free installer alongside the UI. Its digest is
// embedded into the admin bundle so a command never executes a mutable branch.
const installer = readFileSync(new URL("../packaging/install.sh", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const digest = createHash("sha256").update(installer).digest("hex");

export default defineConfig({
  define: { __INSTALL_SHA256__: JSON.stringify(digest) },
  plugins: [{
    name: "culse-installer",
    generateBundle() {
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
