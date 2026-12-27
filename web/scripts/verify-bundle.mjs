/** Verify the final web outputs against BOTH native builds from this CI run. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const assets = fileURLToPath(new URL("../dist/assets/", import.meta.url));
const binaries = process.env.CULSE_AGENT_DIR;
assert.ok(binaries, "CULSE_AGENT_DIR is required");
const sha256 = data => createHash("sha256").update(data).digest("hex");
const files = readdirSync(assets);
const installers = files.filter(file => /^install-.*\.txt$/.test(file));
assert.equal(installers.length, 1);
const script = readFileSync(join(assets, installers[0]), "utf8");
assert.equal(installers[0], `install-${sha256(script)}.txt`);
assert.equal(files.filter(file => file.endsWith(".bin")).length, 2);
for (const arch of ["amd64", "arm64"]) {
  const name = `culse-agent-linux-${arch}`;
  const digest = sha256(readFileSync(join(binaries, name)));
  assert.ok(script.includes(`BUNDLE_${arch.toUpperCase()}='${digest}'`));
  assert.equal(sha256(readFileSync(join(assets, `${name}-${digest}.bin`))), digest);
}
console.log("PASS pinned two-architecture Agent bundle");
