import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleAgents } from "../../scripts/agent-assets.mjs";
import { upgradeCommand, enrollmentCommand, grantOf, remaining, timeLabel } from "../../src/enrollment.ts";

const setup = readFileSync(new URL("../../../packaging/install.sh", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("only explicitly supplied Linux agents are pinned in the credential-free installer", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "culse-bundle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(bundleAgents(undefined, setup), { files: [], installer: setup });
  assert.throws(() => bundleAgents(dir, setup), /No Agent/);
  const amd = join(dir, "culse-agent-linux-amd64");
  writeFileSync(amd, "not an ELF");
  assert.throws(() => bundleAgents(dir, setup), /Invalid/);
  const sample = Buffer.alloc(4096);
  sample.set([127, 69, 76, 70, 2, 1, 1]);
  sample.writeUInt16LE(3, 16);
  sample.writeUInt16LE(183, 18);
  sample.write("culse-agent", 128);
  writeFileSync(amd, sample);
  assert.throws(() => bundleAgents(dir, setup), /Invalid/);
  writeFileSync(join(dir, "culse-agent-linux-arm64"), sample);
  sample.writeUInt16LE(62, 18);
  writeFileSync(amd, sample);
  writeFileSync(join(dir, "not-an-agent"), "ignored");
  const { files, installer } = bundleAgents(dir, setup);
  assert.equal(files.length, 2);
  for (const f of files) {
    const digest = createHash("sha256").update(f.source).digest("hex");
    assert.equal(f.fileName, `assets/culse-agent-linux-${f.arch}-${digest}.bin`);
    assert.ok(installer.includes(`BUNDLE_${f.arch.toUpperCase()}='${digest}'`));
  }
  assert.throws(() => bundleAgents(dir, ""), /placeholder/);
});

const code = "culse_join_" + "a".repeat(64);
const digest = "b".repeat(64);
const ref = "0".repeat(16);

test("one-line bootstrap pins the script and pipes the short code only over stdin", () => {
  const cmd = enrollmentCommand("EXAMPLE.test:8443", digest, code);
  assert.ok(cmd.startsWith("(set +x;"));
  assert.ok(!/\r|\n|culse_tk_|--location|-fsSL/.test(cmd));
  assert.ok(cmd.includes("https://example.test:8443/assets/install-" + digest + ".txt"));
  assert.ok(cmd.includes("wss://example.test:8443/ws/agent"));
  assert.ok(cmd.includes("--enroll-stdin"));
  assert.ok(cmd.includes("sha256sum -c -"));
  assert.ok(cmd.includes("sudo -v"));
  assert.equal(cmd.split(code).length, 2);
  assert.ok(!cmd.slice(cmd.indexOf("sh -c")).includes(code));
  for (const host of ["", "127.0.0.1", "localhost", "bad host", "bad'host", "a:b", "user@site", "a/b", "a; echo test"]) {
    assert.equal(enrollmentCommand(host, digest, code), "");
  }
  assert.equal(enrollmentCommand("a.test", "bad", code), "");
  assert.equal(enrollmentCommand("a.test", digest, code + "'"), "");
});

test("interactive command never contains a code and still verifies the script", () => {
  const cmd = enrollmentCommand("example.test", digest, code, true);
  assert.ok(cmd.includes("--enroll-prompt"));
  assert.ok(!cmd.includes("--enroll-stdin") && !cmd.includes("culse_join_") && !cmd.includes(code));
  assert.ok(cmd.includes("sha256sum -c -") && cmd.includes("/assets/install-" + digest + ".txt"));
  assert.equal(enrollmentCommand("a; echo test", digest, code, true), "");
  assert.ok(setup.includes("stty -echo </dev/tty"));
});

test("malformed grants never produce credentials or extend the ten-minute maximum", () => {
  const raw = { code, ref, expires_in: 600 };
  const start = { wall: 5000, mono: 2000 };
  const grant = grantOf(raw, start);
  assert.ok(grant);
  for (const change of [{ code: "" }, { ref: "bad" }, { expires_in: 0 }, { expires_in: 601 }, { expires_in: 1.5 }]) {
    assert.equal(grantOf({ ...raw, ...change }, start), null);
  }
  assert.equal(timeLabel(remaining(grant, start)), "10:00");
  assert.equal(timeLabel(remaining(grant, { wall: 604999, mono: 2020 })), "00:01");
  assert.equal(remaining(grant, { wall: 605000, mono: 2050 }), 0);
  assert.equal(remaining(grant, { wall: 0, mono: 602000 }), 0);
  assert.equal(remaining(grant, { wall: 4000, mono: 3000 }), 599);
  assert.equal(remaining(null, start), 0);
});

test("a local upgrade is pinned, credential free and has no enrollment operation", () => {
  const sha = "a".repeat(64);
  const command = upgradeCommand("example.test:8443", sha);
  assert.ok(command.includes("install-" + sha + ".txt"));
  assert.match(command, /--upgrade-agent/);
  assert.doesNotMatch(command, /--enroll|--token|culse_join_|culse_tk_|agent\.token/);
  assert.equal(upgradeCommand("example.test", "bad"), "");
  assert.equal(upgradeCommand("example.test; echo", sha), "");
});
