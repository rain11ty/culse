import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

// This is a trusted build input, never a URL supplied by a browser. Accept
// only the two release filenames, not the rest of the artifact directory.
export function bundleAgents(dir, installer) {
  const files = [];
  if (!dir) return { files, installer };
  for (const [arch, machine] of [["amd64", 62], ["arm64", 183]]) {
    const name = `culse-agent-linux-${arch}`;
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size < 64 || stat.size > 3 * 1024 * 1024) throw new Error(`Invalid ${name} file`);
    const source = readFileSync(path);
    if (source.subarray(0, 7).toString("hex") !== "7f454c46020101" ||
        ![2, 3].includes(source.readUInt16LE(16)) || source.readUInt16LE(18) !== machine ||
        !source.includes("culse-agent")) throw new Error(`Invalid ${name} executable or architecture`);
    const digest = createHash("sha256").update(source).digest("hex");
    const key = `BUNDLE_${arch.toUpperCase()}=`;
    if (!installer.includes(`${key}''`)) throw new Error(`Missing installer placeholder ${key}`);
    installer = installer.replace(`${key}''`, `${key}'${digest}'`);
    files.push({ arch, fileName: `assets/${name}-${digest}.bin`, source });
  }
  if (!files.length) throw new Error("No Agent binaries found in CULSE_AGENT_DIR");
  return { files, installer };
}
