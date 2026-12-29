/**
 * culse back office: behaviour of the admin sheets against the mock hub (which keeps what is written and
 * follows the shared hub contracts). Layout invariants of the admin pages live in ui-ux.test.mjs.
 * Runs once per UI language, like that suite.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { launchBrowser } from "./cdp.mjs";
import { BUNDLED, MOCK_PASSWORD, startMockHub } from "./mock-hub.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LANGS = (process.env.CULSE_E2E_LANGS || "zh,en").split(",").map((l) => l.trim()).filter(Boolean);

let hub;
let page;

before(async () => {
  hub = await startMockHub();
  page = await launchBrowser();
});

after(async () => {
  if (page) await page.close();
  if (hub) await hub.close();
});

/** Opens an admin route fresh in `lang` at `w` wide and waits for its sheet. */
async function open(path, lang, w = 1440, ready = ".pane.sheet, .p9-nodes") {
  hub.setAdmin(true);
  await page.setViewport(w, w <= 760 ? 812 : 900, 2);
  await page.goto(hub.url);
  await page.eval(`localStorage.setItem("culse.lang", ${JSON.stringify(lang)});`);
  await page.goto(`${hub.url}${path}`);
  await page.waitFor(`document.querySelector(${JSON.stringify(ready)})`);
  await sleep(60);
}

/** Types into an input the way a user would: the value changes and an input event follows. */
const setInput = (sel, v) => page.eval(`
  const inp = document.querySelector(${JSON.stringify(sel)});
  if (!inp) throw new Error("no input " + ${JSON.stringify(sel)});
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(inp, ${JSON.stringify(v)});
  inp.dispatchEvent(new Event("input", { bubbles: true }));
`);
const value = (sel) => page.eval(`return document.querySelector(${JSON.stringify(sel)}).value;`);
const bytes = (s) => new TextEncoder().encode(s).length;
const text = (sel) => page.eval(`return document.querySelector(${JSON.stringify(sel)})?.textContent.trim() ?? null;`);

/** Waits until an element has stopped moving, so a click lands where it was aimed. */
async function settled(sel) {
  let last = "";
  for (let i = 0; i < 40; i++) {
    const now = await page.eval(`const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [r.left, r.top, r.width, r.height].join();`);
    if (now === last) return;
    last = now;
    await sleep(80);
  }
}

const SEC = (n) => `.pane.sheet section.sec:nth-of-type(${n})`;
const SAVE = ".sheet-f .btn.primary";

for (const LANG of LANGS) describe(`culse back office [${LANG}]`, () => {
  before(() => hub.reset());

  test("E2E-AD-JOIN: create, copy, revoke, replace and expire a one-use command", async () => {
    hub.reset();
    await open("/admin/add", LANG, LANG === "zh" ? 1440 : 320);
    assert.equal(await page.eval("return !!document.querySelector('.join-mode')"), BUNDLED);
    if (!BUNDLED) return;
    await setInput("form.pane.sheet .field:nth-child(2) input", "Remote VPS");
    await page.click(SAVE);
    await page.waitFor("document.querySelector('.join-copy')");
    const created = hub.requests.find(r => r.path === "/api/admin/nodes");
    assert.equal(created.body.enroll, true);
    if (await page.eval("return !!document.querySelector('input[name=join-host]')")) {
      await setInput("input[name=join-host]", "127.0.0.1:28080");
      assert.ok(await page.eval("return document.querySelector('.join-copy').disabled"));
      await setInput("input[name=join-host]", "probe.example.test:8443");
    }
    const hidden = () => page.eval(`return !/culse_join_|culse_tk_/.test(document.body.innerHTML + location.href
      + JSON.stringify(localStorage) + JSON.stringify(sessionStorage))`);
    assert.ok(await hidden());
    await page.eval(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (v) => { window.copied = v; }
    }})`);
    // The CDP click helper scrolls a control to center. Measure document geometry.
    const layout = () => page.eval(`return [".join-sheet",".join-copy",".join-show",".sheet-f"].map(sel => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return [r.x + scrollX, r.y + scrollY, r.width, r.height];
    });`);
    const noAgentDownload = () => page.eval(`return !performance.getEntriesByType('resource').some(
      r => /\\/assets\\/(?:culse-agent-linux-|install-)/.test(new URL(r.name).pathname))`);
    assert.ok(await noAgentDownload());
    const previous = await layout();
    await page.click(".join-copy");
    await page.waitFor("window.copied?.includes('--enroll-stdin')");
    assert.ok(await page.eval("return /culse_join_[0-9a-f]{64}/.test(window.copied) && !window.copied.includes('culse_tk_')"));
    assert.ok(await hidden());
    assert.deepEqual(await layout(), previous, "copy and countdown must not move controls");
    await page.click(".join-prompt input");
    await page.click(".join-copy");
    await page.waitFor("window.copied?.includes('--enroll-prompt')");
    assert.ok(await page.eval("return !window.copied.includes('culse_join_')"));
    await page.click(".join-copy-code");
    await page.waitFor("typeof window.copied === 'string' && window.copied.startsWith('culse_join_') && window.copied.length===75");
    await page.eval('window.writer = navigator.clipboard.writeText; navigator.clipboard.writeText = async () => { throw Error("denied"); }');
    await page.click(".join-copy-code");
    await page.waitFor('document.querySelector(".join-reveal-code")');
    await page.click(".join-show");
    assert.ok(await hidden(), "a failed clipboard copy must not reveal the code with the separate command");
    await page.click(".join-reveal-code");
    assert.ok(!(await hidden()));
    await page.click(".join-reveal-code");
    await page.eval('navigator.clipboard.writeText = window.writer');
    assert.ok(await hidden());
    assert.ok(await page.eval("return document.documentElement.scrollWidth <= innerWidth"));
    await page.click(".join-prompt input");
    await page.click(".join-copy");
    await page.waitFor("window.copied?.includes('--enroll-stdin')");
    await page.click(".join-show");
    await page.waitFor("document.querySelector('.join-sheet pre')?.textContent === window.copied");
    assert.ok(await page.eval("return document.documentElement.scrollWidth <= innerWidth"));
    assert.ok(await noAgentDownload(), "copying or showing a command must not fetch the installer or Agent");
    await page.click(".join-revoke");
    await page.waitFor("document.querySelector('.join-issue') && !document.querySelector('.join-sheet pre')");
    assert.ok(await hidden());
    assert.equal(hub.requests.at(-1).method, "DELETE");
    const path = hub.requests.at(-1).path;
    await page.click(".join-issue");
    await page.waitFor("document.querySelector('.join-copy')");
    await page.eval("navigator.clipboard.writeText = async () => { throw Error('denied') }");
    await page.click(".join-copy");
    await page.waitFor("document.querySelector('.join-sheet [role=alert]')");
    assert.ok(await hidden());
    hub.replaceEnrollment(path.split("/")[4]);
    await page.eval("window.dispatchEvent(new Event('focus'))");
    await page.waitFor("document.querySelector('.join-issue')");
    await page.click(".join-issue");
    await page.waitFor("document.querySelector('.join-copy')");
    await page.eval("const base = Date.now(); Date.now = () => base + 600001;");
    await page.waitFor("document.querySelector('.join-issue')");
    assert.ok(await hidden());
    await page.click(".sheet-f a.btn.primary");
    await page.waitFor("document.querySelector('.p9-nodes')");
    hub.reset();
  });

  test("E2E-AD-JOIN-VERIFY: registration starts after a long identity check and cancelling a reissue stays silent", async () => {
    if (!BUNDLED) return;
    hub.reset();
    await open("/admin/add", LANG, 390);
    await setInput("form.pane.sheet .field:nth-child(2) input", "Wait for verification");
    await page.eval(`
      const realFetch = window.fetch.bind(window);
      let challenged = false;
      window.fetch = async (url, init) => {
        if (init?.method === "POST" && ((url === "/api/admin/nodes" && !challenged) || url.endsWith("/enrollment"))) {
          challenged = true;
          return Response.json({error:"verify_required",factor:true}, {status:403});
        }
        return realFetch(url, init);
      };
    `);
    await page.click(SAVE);
    await page.waitFor('document.querySelector(".verify-password")');
    await page.eval("const base = Date.now(); Date.now = () => base + 601000;");
    await setInput(".verify-password", MOCK_PASSWORD);
    await setInput(".verify-gate .mfa-code", "123456");
    await page.click(".verify-gate button[type=submit]");
    await page.waitFor('document.querySelector(".join-sheet")');
    assert.match(await text(".join-sheet [role=timer]") ?? "", /^(10:00|09:5\d)$/);
    await page.click(".join-revoke");
    await page.waitFor('document.querySelector(".join-issue")');
    await page.click(".join-issue");
    await page.waitFor('document.querySelector(".verify-gate[open]")');
    await page.click(".verify-gate button.btn[type=button]");
    await page.waitFor('!document.querySelector(".verify-gate") && !document.querySelector(".join-issue").disabled');
    assert.equal(await text(".join-sheet [role=alert]"), null);
    hub.reset();
  });

  test("E2E-AD-JOIN-REOPEN: verification only replays the open panel's request for the same node", async () => {
    if (!BUNDLED) return;
    hub.reset();
    hub.setNode("de-01", { online: false });
    await open("/admin/nodes/de-01", LANG, 390, ".join-start");
    await page.eval(`
      const realFetch = window.fetch.bind(window);
      window.issues = 0;
      window.verifications = 0;
      window.fetch = async (url, init) => {
        if (url === "/api/admin/security" && init?.method === "POST") ++window.verifications;
        if (url === "/api/admin/nodes/de-01/enrollment" && init?.method === "POST" && ++window.issues <= 2) {
          // Deliver even an aborted request's late 403 to exercise the replay guard.
          if (window.issues === 1) await new Promise(resolve => { window.releaseFirst = resolve; });
          return Response.json({error:"verify_required",factor:true}, {status:403});
        }
        return realFetch(url, init);
      };
    `);
    await page.click(".join-start");
    await page.click(".join-issue");
    await page.waitFor("window.issues === 1");
    await page.click(".join-sheet .sheet-f .btn.primary");
    await page.waitFor("!document.querySelector('.join-sheet')");
    await page.click(".join-start");
    await page.click(".join-issue");
    await page.waitFor("document.querySelector('.verify-gate[open]')");
    await page.eval("window.releaseFirst()");
    await setInput(".verify-password", MOCK_PASSWORD);
    await setInput(".verify-gate .mfa-code", "123456");
    await page.click(".verify-gate button[type=submit]");
    await page.waitFor("document.querySelector('.join-copy')");
    assert.deepEqual(await page.eval("return [window.verifications, window.issues]"), [1, 3]);
    assert.equal(hub.requests.filter(r => r.method === "POST" && r.path.endsWith("/enrollment")).length, 1);
    hub.reset();
  });

  test("E2E-AD-JOIN-EDIT: an offline install preserves draft edits and ends on connection", async () => {
    if (!BUNDLED) return;
    hub.reset();
    await open("/admin/nodes/de-01", LANG, 390);
    assert.ok(!await page.eval("return document.querySelector('.join-start') !== null"));
    hub.setNode("de-01", { online: false });
    hub.pushTick();
    await page.waitFor("document.querySelector('.join-start')");
    hub.replaceEnrollment("de-01");
    const inp = "form.pane.sheet .field:nth-child(2) input";
    await setInput(inp, "Unsaved sample");
    await page.click(".join-start");
    await page.waitFor("document.querySelector('.join-prior')");
    assert.ok(!await page.eval("return /culse_join_/.test(document.body.innerHTML)"));
    await page.click(".join-prior");
    await page.waitFor("!document.querySelector('.join-prior')");
    assert.equal(hub.requests.at(-1).method, "DELETE");
    await page.click(".join-issue");
    await page.waitFor("document.querySelector('.join-copy')");
    assert.equal(hub.requests.at(-1).path, "/api/admin/nodes/de-01/enrollment");
    hub.setNode("de-01", { online: true });
    hub.pushTick();
    await page.waitFor("!document.querySelector('.join-copy')");
    await page.click(".join-sheet .sheet-f .btn.primary");
    await page.waitFor("!document.querySelector('.join-sheet')");
    assert.equal(await value(inp), "Unsaved sample");
    // Undo our draft before navigating away.
    await page.click(".p9 .ph a");
    await page.waitFor("document.querySelector('.sheet-f .discard')");
    await page.click(".sheet-f .discard");
    await page.waitFor("document.querySelector('.p9-nodes')");
    hub.reset();
  });

  test("E2E-AD-ROUTE: entering the editor must not reset a new scroll after mount", async () => {
    hub.reset();
    await open("/admin/nodes", LANG, 1440, ".p9-nodes");
    await page.eval(`
      const observer = new MutationObserver(() => {
        const control = document.querySelector(".fold-b");
        if (!control) return;
        observer.disconnect();
        control.scrollIntoView({ block: "center" });
        window.firstScroll = scrollY;
      });
      observer.observe(document.body, { childList: true, subtree: true });
    `);
    await page.click(".p9-nodes .p9-actions a:last-child");
    await page.waitFor("window.firstScroll > 0");
    await page.eval(`await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));`);
    assert.ok(await page.eval("return Math.abs(scrollY - window.firstScroll) < 1;"));
  });

  test("E2E-AD-01: text inputs stop at the hub's buffer sizes in bytes, not characters", async () => {
    await open("/admin/nodes/de-01", LANG);
    const cjk = (n) => "测".repeat(n);
    await setInput(`${SEC(1)} .field:nth-child(2) input`, cjk(40));
    await setInput(`${SEC(1)} .field:nth-child(5) input`, cjk(60));
    await setInput(`${SEC(1)} .field:nth-child(6) input`, `${cjk(10)}${"a".repeat(130)}`);
    const name = await value(`${SEC(1)} .field:nth-child(2) input`);
    const pub = await value(`${SEC(1)} .field:nth-child(5) input`);
    const priv = await value(`${SEC(1)} .field:nth-child(6) input`);
    assert.equal(bytes(name), 63, `a node name holds 63 bytes: ${bytes(name)}`);
    assert.equal(name, cjk(21));
    assert.equal(bytes(pub), 126, "a remark holds at most 127 bytes, cut on a character");
    assert.equal(priv, `${cjk(10)}${"a".repeat(97)}`);

    // The prefix the hub stores is what the form sends
    await page.click(SAVE);
    await page.waitFor("document.querySelector('.sheet-f .btn.primary.is-done')");
    const sent = hub.requests.at(-1);
    assert.equal(sent.path, "/api/admin/nodes");
    assert.ok(bytes(sent.body.name) <= 63 && bytes(sent.body.public_remark) <= 127 && bytes(sent.body.private_remark) <= 127);

    // Site title and TCPing target names
    await open("/admin/settings", LANG);
    await setInput(`${SEC(1)} .field input`, cjk(30));
    assert.equal(bytes(await value(`${SEC(1)} .field input`)), 63);
    await open("/admin/settings", LANG);
    await page.click(".x-heading .btn");
    await setInput("#probe-editor .field:first-child input", cjk(30));
    assert.equal(bytes(await value("#probe-editor .field:first-child input")), 45, "a target name holds 47 bytes: 15 CJK characters");
    await setInput("#probe-editor input[spellcheck=false]", "h".repeat(200));
    assert.equal((await value("#probe-editor input[spellcheck=false]")).length, 127);
  });

  test("E2E-AD-02: a quota above 1048576 GiB is refused in the form and never sent", async () => {
    await open("/admin/nodes/de-02", LANG); // no quota yet: the unit is GiB
    const quota = `${SEC(3)} .combo input.input`;
    const before = hub.requests.length;
    await setInput(quota, "1048577");
    await page.click(SAVE);
    await page.waitFor("document.querySelector('.sheet-f .note.err')");
    assert.equal(await page.eval(`return document.querySelector(${JSON.stringify(quota)}).getAttribute("aria-invalid");`), "true");
    assert.match(await text(".sheet-f .note.err"), /1048576/);
    assert.equal(hub.requests.length, before, "an invalid quota is not sent");
    await setInput(quota, "1048576");
    await page.waitFor(`document.querySelector(${JSON.stringify(quota)}).getAttribute("aria-invalid") !== "true"`);
    await page.click(SAVE);
    await page.waitFor("document.querySelector('.sheet-f .btn.primary.is-done')");
    assert.equal(hub.requests.at(-1).body.traffic_quota_gb, 1048576);
  });

  test("CAD survives saving and shows the same currency on the board and monthly equivalent", async () => {
    hub.reset();
    const billing = SEC(2);
    const price = `${billing} .combo input.input`;
    const currency = `${billing} .combo .sel`;
    await open("/admin/nodes/de-02", LANG);
    await setInput(price, "45");
    await page.click(`${currency} .sel-b`);
    const codes = await page.eval(`return [...document.querySelectorAll("${currency} li")].map(el => el.textContent.trim());`);
    assert.ok(codes.includes("CAD"));
    await page.click(`${currency} li:nth-child(${codes.indexOf("CAD") + 1})`);
    await page.click(`${billing} .fg > :nth-child(2) .sel-b`);
    await page.click(`${billing} .sel-m li:nth-child(4)`); // annual
    await page.click(SAVE);
    await page.waitFor("document.querySelector('.sheet-f .btn.primary.is-done')");
    const saved = hub.requests.filter((r) => r.path === "/api/admin/nodes").at(-1).body;
    assert.deepEqual([saved.price, saved.currency, saved.bill_cycle], [45, "CAD", "year"]);
    await open("/admin/nodes/de-02", LANG, 390);
    assert.equal(await text(`${currency} .sel-v .on`), "CAD");
    await open("/", LANG, 390, ".nc-bill");
    assert.match(await text('a[href="/node/de-02"] .f6-price'), /^CA\$45/);
    await open("/node/de-02", LANG, 390, ".detail .kv");
    const detail = await text(".detail");
    assert.ok(detail.includes("CA$45") && detail.includes("CA$3.75"));
    hub.reset();
  });

  test("E2E-AD-03: the TCPing targets live on the Settings page, the Alerts page keeps channels and thresholds", async () => {
    await open("/admin/alerts", LANG);
    assert.equal(await page.eval(`return document.querySelectorAll(".p9-probes").length;`), 0);
    assert.equal(await page.eval(`return document.querySelectorAll(".r7-entry").length;`), 3, "resource, network and renewal rules");
    assert.equal(await page.eval(`return document.querySelectorAll(".pane.sheet section.sec").length;`), 3, "channels, thresholds and reports");

    await open("/admin/settings", LANG);
    assert.equal(await page.eval(`return document.querySelectorAll(".p9-line").length;`), 4);
    await page.click(".x-heading .btn");
    await page.waitFor("document.querySelector('#probe-editor')");
    await setInput("#probe-editor .field:first-child input", "Alternate");
    await setInput("#probe-editor input[spellcheck=false]", "probe.example.com");
    await page.click("#probe-editor .x-ticks input");
    await page.click("#probe-editor button[type=submit]");
    await page.waitFor("document.querySelectorAll('.p9-line').length === 5");
    const sent = hub.requests.at(-1).body.targets;
    assert.equal(sent.length, 5);
    assert.equal(sent[4].id, 0);
    assert.equal(sent[4].host, "probe.example.com");
    assert.equal(sent[4].scope, "only");
    assert.deepEqual(sent[4].ids, ["de-01"]);
    assert.equal(sent[4].interval_sec, 30);
    await page.click("#probe-5");
    await page.waitFor("document.querySelector('#probe-editor')?.contains(document.activeElement)");
    await page.click("#probe-editor .arm");
    await page.waitFor("document.querySelector('#probe-editor .arm.armed')");
    await sleep(400);
    await page.click("#probe-editor .arm");
    await page.waitFor("document.querySelectorAll('.p9-line').length === 4");
  });

  test("E2E-AD-03b: resource thresholds and report schedules validate before save and survive a reload", async () => {
    hub.reset();
    await open("/admin/alerts", LANG);
    await page.click(".p9-resource .r7-disclose");
    const input = (key) => `input[name="${key}"]`;
    const switches = () => page.eval(`return [...document.querySelectorAll(".reports .sw")].map((el) => el.getAttribute("aria-checked") === "true");`);
    assert.deepEqual(await switches(), [false, false, false]);
    assert.equal(await value(input("daily_warn_gib")), "0");
    const before = hub.requests.length;
    await setInput(input("cpu_warn_pct"), "101");
    await page.click(SAVE);
    await page.waitFor("document.querySelector('.sheet-f .note.err')");
    assert.equal(hub.requests.length, before);
    await setInput(input("cpu_warn_pct"), "80");
    await setInput(input("tx_warn_mbps"), "1000001");
    await page.click(SAVE);
    await page.waitFor("document.querySelector('.sheet-f .note.err')?.textContent.includes('1000000')");
    assert.equal(hub.requests.length, before);
    await setInput(input("tx_warn_mbps"), "200");
    await setInput(input("daily_warn_gib"), "50.5");
    await page.click(SAVE);
    await page.waitFor("document.querySelector('.sheet-f .note.err')?.textContent.includes('GiB')");
    assert.equal(hub.requests.length, before);
    const values = {
      daily_warn_gib: 50,
      cpu_warn_pct: 80, ram_warn_pct: 90, disk_warn_pct: 95, rx_warn_mbps: 1000, tx_warn_mbps: 200,
      resource_hold_sec: 180, report_hour: 0, report_utc_offset: -7
    };
    for (const [key, n] of Object.entries(values)) await setInput(input(key), String(n));
    await page.click(".reports .field:first-child .sw");
    await page.click(".reports .field:nth-child(3) .sw");
    await page.click(SAVE);
    await page.waitFor("document.querySelector('.sheet-f .btn.primary.is-done')");
    const { path, body } = hub.requests.at(-1);
    assert.equal(path, "/api/admin/settings");
    for (const [key, v] of Object.entries({ ...values, report_daily: true, report_weekly: false, report_monthly: true })) assert.equal(body[key], v, key);
    await open("/admin/alerts", LANG);
    await page.click(".p9-resource .r7-disclose");
    assert.deepEqual(await switches(), [true, false, true]);
    for (const [key, n] of Object.entries(values)) assert.equal(await value(input(key)), String(n), key);
  });

  test("preview uses unsaved public fields, maintenance is separate from credential revocation", async () => {
    hub.reset();
    await open("/admin/nodes/de-01", LANG, 390);
    const click = async sel => {
      await page.waitFor(`document.querySelector(${JSON.stringify(sel)})?.disabled === false`);
      await page.eval(`document.querySelector(${JSON.stringify(sel)}).click()`);
    };
    await setInput(SEC(1) + " .field:nth-child(2) input", "Local draft");
    await click(".guest-review .fold-b");
    await page.waitFor('document.querySelector(".guest-review .nc-n")?.textContent === "Local draft"');
    assert.ok(await page.eval('return !document.querySelector(".guest-review [inert], .guest-review a[href]")'));
    const previewHeight = () => page.eval('return document.querySelector(".guest-review").offsetHeight');
    const oldHeight = await previewHeight();
    const req = hub.requests.find(r => r.path.endsWith("/preview"));
    assert.ok(req && !("private_remark" in req.body) && !("interfaces" in req.body));
    assert.ok(!hub.requests.find(r => r.path === "/api/admin/nodes"));
    assert.equal(await page.eval('return document.documentElement.scrollWidth <= innerWidth'), true);
    await setInput(SEC(1) + " .field:nth-child(2) input", "Next name");
    assert.equal(await previewHeight(), oldHeight, "debounced refresh must not collapse the guest card");
    await page.waitFor('document.querySelector(".guest-review .nc-n")?.textContent === "Next name"');
    assert.equal(await previewHeight(), oldHeight);
    hub.reset();
    await open("/admin/nodes/de-01", LANG);
    assert.equal(await page.eval('return document.querySelectorAll(".node-operations .fold-i button").length'), 0);
    await click(".node-operations .fold-b");
    await page.waitFor('document.querySelector(".node-operations .fold.open > .fold-c")?.getAnimations().length === 0');
    await click(".node-operations .btn.ghost");
    await setInput(".ops-clock","25:80");
    assert.ok(await page.eval('return document.querySelector(".ops-start").disabled'));
    await settled(".node-operations .sel button");
    await page.click(".node-operations .sel button");
    await page.waitFor('document.querySelector(".node-operations .sel-m")');
    await settled(".node-operations .sel-m li:nth-child(2)");
    await page.click(".node-operations .sel-m li:nth-child(2)");
    await setInput(".ops-clock","12:45");
    await page.waitFor('!document.querySelector(".ops-start").disabled');
    await click(".ops-start");
    await page.waitFor("document.querySelector('.ops-end')");
    const local = new Date(hub.requests.at(-1).body.mute_until*1000);
    assert.deepEqual([local.getHours(), local.getMinutes()], [12,45]);
    await click(".ops-end");
    await page.waitFor("document.querySelector('.ops-30')");
    await click(".ops-30");
    await page.waitFor("document.querySelector('.ops-end')");
    assert.ok(hub.requests.at(-1).body.mute_until > 0);
    await click(".ops-end");
    await page.waitFor("document.querySelector('.ops-30') && !document.querySelector('.ops-end')");
    assert.equal(hub.requests.at(-1).body.mute_until, 0);
    await click(".ops-pause");
    assert.ok(!hub.requests.at(-1).body.pause);
    await sleep(550);
    await click(".ops-pause");
    await page.waitFor("document.querySelector('.ops-paused')");
    assert.ok(hub.requests.at(-1).body.pause);
    await click(".ops-archive");
    await sleep(550);
    await click(".ops-archive");
    await page.waitFor('location.pathname === "/admin/nodes" && document.querySelector(".archive-list .fold-b")');
    await click(".archive-list .fold-b");
    await click(".ops-restore");
    await sleep(550);
    await click(".ops-restore");
    await page.waitFor('!document.querySelector(".archive-list")');
    assert.equal(hub.requests.at(-1).body.archive, false);
    assert.ok(await page.eval('return !!document.querySelector(".agent-versions")'),
      "The separate Agent version panel stays available after restoring the last archive");
    hub.reset();
  });

  test("compact renewal plan and private capacity labels fit a narrow screen", async () => {
    hub.reset();
    try {
      const soon = new Date(Date.now()+86400000*6).toISOString().slice(0,10);
      hub.showOnly(["de-01","de-02","de-03"]);
      hub.setNode("de-01", { price:45,currency:"CAD",bill_cycle:"year",expires_at:soon,
        cores:4,cpu_quota_milli:1500,disk_free_mib:768,steal_permille:23,online:true,metric_age_sec:0 });
      hub.setNode("de-02", { price:0,bill_cycle:"year",expires_at:soon });
      hub.setNode("de-03", { access_state:3,price:500,bill_cycle:"year",expires_at:soon });
      await open("/admin/nodes",LANG,320);
      await page.eval("document.querySelector('.renewal-plan .fold-b').click()");
      await page.waitFor("document.querySelectorAll('.renewal-plan .session-row').length===2");
      const plan = await page.eval("return document.querySelector('.renewal-plan').textContent");
      assert.match(plan,/210\.15/);
      assert.doesNotMatch(plan,/500/);
      assert.ok(await page.eval("return document.documentElement.scrollWidth<=innerWidth"));
      await page.goto(hub.url+"/node/de-01");
      await page.waitFor("document.querySelector('.gz:nth-child(3) em')");
      assert.match(await page.eval("return document.querySelector('.gz:first-child em').textContent"), /1\.5/);
      assert.match(await page.eval("return document.querySelector('.gz:nth-child(3) em').textContent"),/768/);
      assert.ok(await page.eval("return document.documentElement.scrollWidth<=innerWidth"));
    } finally { hub.reset(); }
  });

  test("E2E-AD-JOIN-VERSION: local updates use only the matching installer and no grant", async () => {
    hub.reset();
    await open("/admin/nodes", LANG, 390);
    await page.eval('document.querySelector(".agent-versions .fold-b").click()');
    await page.waitFor('document.querySelector(".agent-versions .session-row")');
    if (!BUNDLED) return;
    await setInput(".update-host","https://invalid.test/path");
    assert.ok(await text(".agent-versions [role=alert]"));
    await setInput(".update-host","example.test");
    await page.waitFor('document.querySelector(".update-show")');
    await page.eval('document.querySelector(".update-show").click()');
    await page.waitFor('document.querySelector(".agent-versions pre")');
    const command = await page.eval('return document.querySelector(".agent-versions pre").textContent');
    assert.match(command,/--upgrade-agent/);
    assert.doesNotMatch(command,/--enroll|--token|culse_join_/);
    assert.ok(!hub.requests.some(r=>r.path.endsWith("/enrollment")));
    assert.ok(await page.eval("return document.documentElement.scrollWidth <= innerWidth"));
  });

  test("cancelled admin actions stay idle and failed inventory reads distinguish completed writes", async () => {
    hub.reset();
    try {
      await open("/admin/settings", LANG, 390);
      await page.eval(`
        const realFetch = window.fetch.bind(window);
        let failList = false, rejectVerify = true;
        window.fetch = async (url, init) => {
          if (url === "/api/admin/backup") return Response.json({error:"verify_required"}, {status:403});
          if (url === "/api/admin/security") {
            if (failList && !init?.method) return new Response("", {status:503});
            const action = init?.body && JSON.parse(init.body).action;
            if (action === "verify" && rejectVerify) {
              rejectVerify = false;
              return Response.json({error:"secure_channel_required"}, {status:403});
            }
            const result = await realFetch(url, init);
            if (action === "revoke" && result.ok) failList = true;
            return result;
          }
          return realFetch(url, init);
        };
      `);
      await page.click(".data-settings button");
      await page.waitFor('document.querySelector(".verify-gate[open]")');
      await page.click(".verify-gate button.btn[type=button]");
      await page.waitFor('!document.querySelector(".verify-gate") && !document.querySelector(".data-settings button").disabled');
      assert.equal(await text(".backup-summary [role=alert]"), null);
      await page.click(".session-open");
      await page.waitFor('document.querySelector(".session-end")');
      await page.click(".session-end");
      await page.waitFor('document.querySelector(".verify-password")');
      await setInput(".verify-password", MOCK_PASSWORD);
      await setInput(".verify-gate .mfa-code", "123456");
      await page.click(".verify-gate button[type=submit]");
      await page.waitFor('document.querySelector(".verify-gate [role=alert]")');
      assert.match(await text(".verify-gate [role=alert]"), /HTTPS/);
      await setInput(".verify-gate .mfa-code", "123456");
      await page.click(".verify-gate button[type=submit]");
      await page.waitFor('document.querySelector(".session-list [role=alert]")');
      assert.match(await text(".session-list [role=alert]"), /已完成|completed/i);
      assert.equal(await text(".session-end"), null);
    } finally { hub.reset(); }
  });

  test("security inventory requires confirmation, cancels safely and revokes a single session", async () => {
    hub.reset();
    try {
      await open("/admin/settings", LANG, 390);
      const click = async (sel) => {
        await page.waitFor(`document.querySelector(${JSON.stringify(sel)})?.disabled === false`);
        await page.eval(`document.querySelector(${JSON.stringify(sel)}).click()`);
      };
      await click(".session-open");
      await click(".session-end");
      await click(".verify-gate button.btn[type=button]");
      await page.waitFor('!document.querySelector(".verify-gate") && document.querySelector(".session-end")');
      await click(".session-end");
      await page.waitFor(`document.querySelector(".verify-gate[open] .verify-password")`);
      await setInput(".verify-password", MOCK_PASSWORD);
      await setInput(".verify-gate .mfa-code", "100000");
      await click(".verify-gate button[type=submit]");
      await page.waitFor('document.querySelector(".verify-gate [role=alert]")');
      await setInput(".verify-gate .mfa-code", "123456");
      await click(".verify-gate button[type=submit]");
      await page.waitFor('!document.querySelector(".verify-gate") && !document.querySelector(".session-end")');
      await click(".notice-pref input");
      await page.waitFor('document.querySelector(".notice-pref input")?.checked');
      assert.ok(await page.eval("return document.documentElement.scrollWidth <= innerWidth"));
    } finally { hub.reset(); }
  });

  test("two-step setup, recovery, sign-in challenge and removal stay inside settings", async () => {
    hub.reset();
    try {
      await open("/admin/settings", LANG, 390);
      const click = async (sel) => {
        await page.waitFor(`document.querySelector(${JSON.stringify(sel)})?.disabled === false`);
        await page.eval(`document.querySelector(${JSON.stringify(sel)}).click()`);
      };
      await click(".mfa-begin");
    assert.equal(await page.eval('return document.querySelectorAll("input[autocomplete=current-password]").length'), 1);
      await setInput(".mfa-password", MOCK_PASSWORD);
      await click(".mfa-submit");
      await page.waitFor(`document.querySelector(".mfa svg path") && document.querySelectorAll(".mfa-codes code").length === 6`);
      assert.equal(await page.eval('return document.documentElement.scrollWidth <= innerWidth'), true);
      await setInput(".mfa-code", "123456");
      assert.ok(await page.eval('return document.querySelector(".mfa-submit").disabled'));
      await click(".mfa input[type=checkbox]");
      await click(".mfa-submit");
      await page.waitFor('document.querySelector(".mfa-renew")');
      assert.equal(await page.eval('return document.body.textContent.includes("ABCDEFGH")'), false);
      hub.setAdmin(false);
      await page.goto(`${hub.url}/login`);
      await page.waitFor('document.querySelector(".login")');
      await setInput(".login [name=username]", "admin");
      await setInput(".login [name=password]", MOCK_PASSWORD);
      await click(".login button[type=submit]");
      await page.waitFor('document.querySelector(".login [name=code]")');
      await setInput(".login [name=code]", "123456");
      await click(".login button[type=submit]");
      await page.waitFor('location.pathname !== "/login"');
      await open("/admin/settings", LANG);
      await click(".mfa-renew");
      await setInput(".mfa-password", MOCK_PASSWORD);
      await setInput(".mfa-code", "123456");
      await click(".mfa-submit");
      await page.waitFor('document.querySelector(".mfa-codes")');
      assert.equal(await page.eval('return !!document.querySelector(".mfa svg")'), false);
      assert.ok(await page.eval('return document.querySelector(".mfa-close").disabled'));
    await click(".mfa input[type=checkbox]");
    await click(".mfa-close");
      await click(".mfa-disable");
      await setInput(".mfa-password", MOCK_PASSWORD);
      await setInput(".mfa-code", "123456");
      await click(".mfa-submit");
      await page.waitFor('document.querySelector(".mfa-begin")');
    } finally { hub.reset(); }
  });

  test("alert history paginates per-channel results and handles refresh errors on mobile", async () => {
    hub.reset();
    const url = "/api/admin/alerts/history";
    hub.setAdmin(false);
    assert.equal((await fetch(hub.url + url)).status, 401);
    hub.setEvents(Array.from({ length: 11 }, (_, i) => ({
      id: 11 - i, ts: 1772600000 - i, node: "de-01", kind: i ? "node_recovered" : "resource_high",
      channel: i ? "telegram" : "webhook", state: i ? "sent" : "failed", code: i ? 200 : 403,
      duration: i ? 128 : 0, detail: i ? "" : "CPU"
    })));
    await open("/admin/alerts", LANG, 375, ".events .event-result");
    assert.equal(await text("#event-title"), LANG === "en" ? "Alert history" : "告警事件历史");
    assert.equal(await page.eval("return document.querySelectorAll('.event-result').length;"), 10);
    assert.match(await text(".event-result.err"), /403/);
    assert.match(await text(".event-kind"), /CPU/);
    assert.equal(await page.eval("return document.documentElement.scrollWidth <= innerWidth;"), true);
    // Simulate a stuck history fetch without freezing the rest of the browser.
    await page.eval(`
      const realFetch = window.fetch, schedule = window.setTimeout;
      window.fetch = (url, opts) => {
        if (url !== '/api/admin/alerts/history') return realFetch(url, opts);
        window.fetch = realFetch;
        return new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(Error("timeout"))));
      };
      window.setTimeout = (fn, delay, ...args) => schedule(fn, delay === 15000 ? 60 : delay, ...args);
    `);
    await page.click(".events-h .btn");
    await page.waitFor("document.querySelector('.events [role=alert]') && !document.querySelector('.events-h button').disabled");
    assert.ok(await text(".events .event-result"));
    await page.click(".events-h .btn");
    await page.waitFor("!document.querySelector('.events [role=alert]') && !document.querySelector('.events-h button').disabled");
    await page.click(".events-pages button:last-child");
    await page.waitFor("document.querySelectorAll('.event-result').length === 1");
    assert.match(await text(".event-kind"), LANG === "en" ? /Back online · 2m 8s/ : /恢复上线 · 2 分 8 秒/);
    hub.fault("GET", new RegExp(`^${url}$`), 500, "unavailable");
    await page.click(".events-h .btn");
    await page.waitFor("document.querySelector('.events [role=alert]')");
    hub.setEvents([]);
    await page.click(".events-h .btn");
    await page.waitFor("document.querySelector('.events-empty') && !document.querySelector('.events-h button').disabled");
    assert.equal(await text(".events-empty"), LANG === "en" ? "No alert events yet" : "暂无告警事件");
    assert.equal(hub.requests.length, 0);
    hub.reset();
  });

  test("resuming a suspended admin tab refreshes state once without losing the draft", async () => {
    hub.reset();
    await open("/admin/alerts", LANG);
    const sel = `${SEC(1)} .field:nth-child(2) input`;
    await setInput(sel, "123456");
    await page.eval(`
      const original = window.fetch;
      window.stateRefreshes = 0;
      window.fetch = (...args) => {
        if (args[0] === "/api/state") window.stateRefreshes++;
        return original(...args);
      };
      const now = performance.now();
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
      Object.defineProperty(performance, "now", { configurable: true, value: () => now + 310000 });
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
      delete performance.now;
      window.fetch = original;
    `);
    hub.pushTick();
    await page.waitFor("document.querySelector('.last-update')");
    assert.equal(await page.eval("return window.stateRefreshes;"), 1);
    assert.equal(await value(sel), "123456");
    assert.equal(hub.requests.length, 0);
    // Clear the draft to avoid the normal leave-page guard.
    await setInput(sel, "");
    await sleep(100);
    hub.reset();
  });

  test("E2E-AD-04: the test notification sends the form's values, waits for the hub's verdict and answers in place", async () => {
    hub.reset();
    hub.setAlertTestDelay(700);
    await open("/admin/alerts", LANG);
    const words = LANG === "en"
      ? { none: /Fill in Telegram or a webhook/, token: /Telegram rejected this token/, down: /Cannot reach the webhook/, notFound: /webhook address does not exist/ }
      : { none: /先填写 Telegram 或 Webhook/, token: /Telegram 拒绝了这个 Token/, down: /连不上 Webhook/, notFound: /Webhook 地址不存在/ };
    const TEST_BTN = ".channel-actions .lead";
    const fields = { tgToken: `${SEC(1)} .field:nth-child(1) input`, tgChat: `${SEC(1)} .field:nth-child(2) input`, wh: `${SEC(1)} .field:nth-child(3) input` };
    const foot = () => page.eval(`
      const f = document.querySelector(".channel-actions").getBoundingClientRect();
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10); };
      return { f: box(document.querySelector(".channel-actions")), test: box(document.querySelector(${JSON.stringify(TEST_BTN)})), save: box(document.querySelector(".channel-actions .btn.primary")) };
    `);
    // The history section below the form leaves room to scroll. Match click()'s
    // scroll position before comparing the footer across the three states.
    await page.eval(`document.querySelector(${JSON.stringify(TEST_BTN)}).scrollIntoView({ block: "center" });`);
    const idle = await foot();

    // No channel anywhere: the hub says so, in the row
    await page.click(TEST_BTN);
    await page.waitFor("document.querySelector('.sheet-f .note.err')");
    assert.match(await text(".sheet-f .note.err"), words.none);
    assert.deepEqual(hub.requests.at(-1).body, { telegram_chat_id: "", webhook_url: "" }, "explicitly blank destinations disable both channels");

    // A bad token: busy while the hub works, then the Telegram verdict at the button; nothing was saved
    await setInput(fields.tgToken, "bad");
    await setInput(fields.tgChat, "12345");
    const writes = hub.requests.filter((r) => r.path === "/api/admin/settings").length;
    await page.click(TEST_BTN);
    await page.waitFor(`document.querySelector(${JSON.stringify(TEST_BTN)}).getAttribute("aria-busy") === "true"`);
    const busy = await foot();
    await page.waitFor("document.querySelector('.sheet-f .note.err')");
    assert.match(await text(".sheet-f .note.err"), words.token);
    assert.deepEqual(hub.requests.at(-1).body, { telegram_bot_token: "bad", telegram_chat_id: "12345", webhook_url: "" }, "unsaved values are what is tested");
    assert.equal(hub.requests.filter((r) => r.path === "/api/admin/settings").length, writes, "a test saves nothing");
    const failed = await foot();
    for (const k of ["f", "test", "save"]) {
      assert.deepEqual(busy[k], idle[k], `${k} must not move while the test runs`);
      assert.deepEqual(failed[k], idle[k], `${k} must not move when the verdict is an error`);
    }

    // A webhook that cannot be reached, one that does not exist
    await setInput(fields.tgToken, "");
    await setInput(fields.tgChat, "");
    await setInput(fields.wh, "https://hooks.down.example/x");
    await page.click(TEST_BTN);
    await page.waitFor(`/${words.down.source}/.test(document.querySelector('.sheet-f .note.err')?.textContent || "")`);
    await setInput(fields.wh, "https://hooks.example/404");
    await page.click(TEST_BTN);
    await page.waitFor(`/${words.notFound.source}/.test(document.querySelector('.sheet-f .note.err')?.textContent || "")`);

    // A good one: the check answers in the button, the error is gone, and a hub that reports `ok` is believed
    await setInput(fields.wh, "https://hooks.example/ok");
    await page.click(TEST_BTN);
    await page.waitFor(`document.querySelector(${JSON.stringify(TEST_BTN)}).classList.contains("is-done")`);
    assert.equal(await page.eval(`return document.querySelectorAll(".sheet-f .note.err").length;`), 0);
    assert.deepEqual((await foot()).save, idle.save);
    await sleep(2200);
    assert.equal(await page.eval(`return document.querySelector(${JSON.stringify(TEST_BTN)}).classList.contains("is-done");`), false, "the check goes after two seconds");

    // A test already running when the page opens is followed to its end
    hub.setAlertTestDelay(1200);
    const started = await fetch(`${hub.url}/api/admin/alerts/test`, { method: "POST", body: JSON.stringify({ webhook_url: "https://hooks.example/404" }) });
    assert.equal(started.status, 200);
    await open("/admin/alerts", LANG);
    await page.waitFor(`document.querySelector(${JSON.stringify(TEST_BTN)}).getAttribute("aria-busy") === "true"`);
    await page.waitFor(`/${words.notFound.source}/.test(document.querySelector('.sheet-f .note.err')?.textContent || "")`);
    hub.reset();
  });

  test("E2E-AD-04b: only an explicit admin test success can confirm delivery", async () => {
    const expired = LANG === "en" ? /Session expired/ : /登录已过期/;
    const missing = LANG === "en" ? /No test result/ : /未收到测试结果/;
    hub.reset();
    hub.setAlertTestDelay(0);
    const saved = await fetch(`${hub.url}/api/admin/settings`, { method: "POST", body: JSON.stringify({ webhook_url: "https://hooks.example/ok" }) });
    assert.equal(saved.status, 200);
    await open("/admin/alerts", LANG);
    for (const [reply, message] of [
      [{ is_admin: false }, expired],
      [{ is_admin: true, alert_test: { state: "idle" } }, missing],
      [{ is_admin: false, alert_test: { state: "ok" } }, expired],
      [{ is_admin: true }, missing]
    ]) {
      hub.setAlertTestPoll(reply);
      await page.click(".sheet-f .btn.lead");
      await page.waitFor(`/${message.source}/.test(document.querySelector('.sheet-f .note.err')?.textContent || "")`);
      assert.equal(await page.eval(`return !!document.querySelector(".sheet-f .btn.lead.is-done");`), false);
      hub.setAlertTestPoll(undefined);
    }
    hub.reset();
  });

  test("E2E-AD-05: reissuing a token is an armed two-press, shows the install step with the new token, and keeps unsaved edits", async () => {
    hub.reset();
    await open("/admin/nodes/de-01", LANG);
    const reissueBtn = ".sheet-f .arm-g > .arm-w:nth-child(2) .arm";
    const deleteBtn = ".sheet-f .arm-g > .arm-w:nth-child(1) .arm";
    const keep = "Edited name";
    await setInput(`${SEC(1)} .field:nth-child(2) input`, keep);
    const geometry = () => page.eval(`
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10); };
      return [".ph", ".sheet-f", ".sheet-f .btn.primary", ${JSON.stringify(deleteBtn)}, ${JSON.stringify(reissueBtn)}].map((s) => box(document.querySelector(s)));
    `);
    await page.eval(`document.querySelector(${JSON.stringify(reissueBtn)}).scrollIntoView({block:"center"});`);
    const idle = await geometry();
    const before = hub.requests.length;

    // First press arms: red, nothing sent, nothing moves
    await page.click(reissueBtn);
    await page.waitFor(`document.querySelector(${JSON.stringify(reissueBtn)}).classList.contains("armed")`);
    assert.equal(hub.requests.length, before, "the first press only arms the button");
    assert.deepEqual(await geometry(), idle, "arming moves nothing");
    await page.waitFor(`document.querySelector(".sheet-f .note").textContent.length > 0`);
    assert.equal(await text(".sheet-f .note"), LANG === "en" ? "The agent disconnects at once, the old token stops working" : "Agent 立即断开，旧 Token 失效", "the hint is read in the note slot");
    // Arming the other button moves nothing either
    await page.click(deleteBtn);
    await page.waitFor(`document.querySelector(${JSON.stringify(deleteBtn)}).classList.contains("armed")`);
    assert.deepEqual(await geometry(), idle, "arming delete moves nothing");
    // Standing down again (Escape) sends nothing either
    await page.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));`);
    await page.waitFor(`!document.querySelector(${JSON.stringify(reissueBtn)}).classList.contains("armed")`);

    // A failure stays at the editor, in the footer note
    hub.fault("POST", /\/token$/, 500, "token_failed");
    await page.click(reissueBtn);
    await sleep(400);
    await page.click(reissueBtn);
    await page.waitFor("document.querySelector('.sheet-f .note.err')");
    assert.match(await text(".sheet-f .note.err"), LANG === "en" ? /could not create a token/ : /没能生成 Token/);
    assert.equal(await page.eval(`return !!document.querySelector(".codebox");`), false);
    assert.deepEqual(await geometry(), idle, "a failure moves nothing");

    // The second press, after the guard time, reissues: the install step shows the new token
    await page.click(reissueBtn);
    await sleep(400);
    await page.click(reissueBtn);
    await page.waitFor("document.querySelector('.install-token')");
    assert.equal(await text(".install-token"), "reissued-de-01-1");
    await setInput('input[name="install-host"]', "127.0.0.1:28080");
    await page.waitFor("!document.querySelector('.codebox:not(.install-token)')");
    await setInput('input[name="install-host"]', "probe.example.com:8443");
    await page.waitFor("document.querySelector('.codebox:not(.install-token)')");
    assert.doesNotMatch(await text(".codebox"), /reissued-de-01-1|master/);
    assert.match(await text(".codebox"), /--token-prompt/);
    assert.match(await text(".codebox"), /install-[0-9a-f]{64}\.txt/);
    assert.match(await text(".codebox"), /--binary \.\/culse-agent/);
    assert.match(await text(".codebox"), /probe\.example\.com:8443/);
    await page.click(".sec:nth-of-type(2) [role=radio]:last-child");
    await page.waitFor("!document.querySelector('.codebox').textContent.includes('--binary')");
    assert.doesNotMatch(await text(".codebox"), /reissued-de-01-1|127\.0\.0\.1/);
    assert.equal(hub.requests.at(-1).path, "/api/admin/nodes/de-01/token");
    assert.match(await text(".codebox"), /--hub 'wss:\/\/[^']+\/ws\/agent'/);
    assert.ok(await page.eval(`return document.querySelector(".pane.sheet .copy, .sheet-f .btn.swap") !== null;`), "a copy button is there");

    // Done returns to the editor with the edit still in it
    await page.eval(`[...document.querySelectorAll(".sheet-f button.btn.primary")].at(-1).click();`);
    await page.waitFor("document.querySelector('.sheet-f .discard')");
    await page.click(".sheet-f .discard");
    await page.waitFor("!document.querySelector('.codebox')");
    assert.equal(await value(`${SEC(1)} .field:nth-child(2) input`), keep, "unsaved edits survive the install step");
    hub.reset();
  });

  test("E2E-AD-06: Save is quiet until something differs; leaving with changes is held in the footer row and moves nothing", async () => {
    hub.reset();
    const NAME = `${SEC(1)} .field:nth-child(2) input`;
    const quiet = () => page.eval(`return document.querySelector(${JSON.stringify(SAVE)}).getAttribute("aria-disabled") === "true";`);
    const here = () => page.eval(`return location.pathname;`);
    const prevented = () => page.eval(`const ev = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(ev); return ev.defaultPrevented;`);
    const geometry = () => page.eval(`
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10); };
      const q = (s) => document.querySelector(s);
      return { foot: box(q(".sheet-f")), del: q(".sheet-f .arm") ? box(q(".sheet-f .arm")) : null, save: box(q(${JSON.stringify(SAVE)})), pane: box(q(".pane.sheet")), over: document.documentElement.scrollWidth - innerWidth };
    `);
    const discardBtn = ".sheet-f > .discard";
    const nav = (tab) => `.nav a[href="/admin/${tab}"]`;
    // The guard registers after the next paint: wait for it before navigating
    const guarded = () => page.waitFor(`(() => { const ev = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(ev); return ev.defaultPrevented; })()`);

    // Clean: quiet, focusable, silent, and nothing holds the page
    await open("/admin/nodes/de-01", LANG);
    assert.equal(await quiet(), true, "Save is quiet while nothing differs");
    assert.equal(await page.eval(`const b = document.querySelector(${JSON.stringify(SAVE)}); b.focus(); return document.activeElement === b;`), true, "a quiet Save can still be focused");
    const sent = hub.requests.length;
    await page.click(SAVE);
    await page.eval(`document.querySelector("form.sheet").requestSubmit();`);
    await sleep(80);
    assert.equal(hub.requests.length, sent, "a quiet Save sends nothing, by click or by Enter");
    assert.equal(await prevented(), false, "a clean sheet does not hold the tab");
    await page.click(nav("alerts"));
    await page.waitFor("location.pathname === '/admin/alerts'");

    // Dirty: Save wakes, the tab is held, a navigation is held in the footer row without moving anything
    await open("/admin/nodes/de-01", LANG);
    const g0 = await geometry();
    await setInput(NAME, "Probe node");
    await page.waitFor(`document.querySelector(${JSON.stringify(SAVE)}).getAttribute("aria-disabled") !== "true"`);
    await page.waitFor(`(() => { const ev = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(ev); return ev.defaultPrevented; })()`);
    assert.deepEqual(await geometry(), g0, "a Save that wakes up moves nothing");
    await page.click(nav("alerts"));
    await page.waitFor("document.querySelector('.sheet-f .note.held')");
    assert.equal(await here(), "/admin/nodes/de-01", "the navigation is held");
    assert.match(await text(".sheet-f .note.held"), LANG === "en" ? /^Unsaved changes$/ : /^有未保存的修改$/);
    const g1 = await geometry();
    for (const k of ["foot", "del", "save", "pane"]) assert.deepEqual(g1[k], g0[k], `${k} must not move when the row asks about leaving`);
    const rects = await page.eval(`
      const r = (s) => { const b = document.querySelector(s).getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom }; };
      return { del: r(".sheet-f .arm"), note: r(".sheet-f .note"), discard: r(${JSON.stringify(discardBtn)}), save: r(${JSON.stringify(SAVE)}) };
    `);
    assert.ok(rects.del.r <= rects.note.l + 0.5 && rects.note.r <= rects.discard.l + 0.5 && rects.discard.r <= rects.save.l + 0.5, `the row's parts sit side by side: ${JSON.stringify(rects)}`);

    // Escape puts the question away; the sheet and its edit are untouched
    await sleep(80);
    await page.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));`);
    await page.waitFor("!document.querySelector('.sheet-f .note.held')");
    assert.equal(await value(NAME), "Probe node");
    assert.deepEqual(await geometry(), g0);

    // Discard goes where the click was headed, and the edit is gone
    await page.click(nav("alerts"));
    await page.waitFor("document.querySelector('.sheet-f .note.held')");
    await page.click(discardBtn);
    await page.waitFor("location.pathname === '/admin/alerts'");
    assert.equal(await prevented(), false, "after discarding nothing holds the tab");
    await page.click(".nav a[href='/admin/nodes']");
    await page.waitFor("document.querySelector('.p9-nodes')");

    // Save from the question saves, then goes on
    await open("/admin/nodes/de-01", LANG);
    await setInput(NAME, "Saved from the row");
    await guarded();
    await page.click(nav("settings"));
    await page.waitFor("document.querySelector('.sheet-f .note.held')");
    await page.click(SAVE);
    await page.waitFor("location.pathname === '/admin/settings'");
    assert.equal(hub.requests.filter((r) => r.path === "/api/admin/nodes").at(-1).body.name, "Saved from the row");
    await open("/admin/nodes/de-01", LANG);
    assert.equal(await value(NAME), "Saved from the row");
    assert.equal(await quiet(), true, "right after loading what was saved, Save is quiet again");

    // A plain save answers in the button, then is quiet again; "4.50" is the same price as 4.5
    await setInput(NAME, "Saved twice");
    await page.waitFor(`document.querySelector(${JSON.stringify(SAVE)}).getAttribute("aria-disabled") !== "true"`);
    await page.click(SAVE);
    await page.waitFor(`document.querySelector(${JSON.stringify(SAVE)}).classList.contains("is-done")`);
    assert.equal(await quiet(), false, "the check after saving is not dimmed");
    await sleep(2300);
    assert.equal(await quiet(), true);
    assert.equal(await prevented(), false);
    const price = `${SEC(2)} .combo input.input`;
    const was = await value(price);
    await setInput(price, `${Number(was) || 4.5}0`);
    assert.equal(await quiet(), true, "writing a number another way is no change");
    await setInput(price, "");
    await page.waitFor(`document.querySelector(${JSON.stringify(SAVE)}).getAttribute("aria-disabled") !== "true"`);

    // The same on the other two sheets
    await open("/admin/alerts", LANG);
    assert.equal(await quiet(), true);
    await setInput(`${SEC(1)} .field:nth-child(2) input`, "-100200");
    await guarded();
    await page.click(nav("settings"));
    await page.waitFor("document.querySelector('.sheet-f .note.held')");
    await page.click(discardBtn);
    await page.waitFor("location.pathname === '/admin/settings'");
    await page.waitFor("document.querySelector('.p9-probes')");
    assert.equal(await quiet(), true);
    await setInput(`${SEC(1)} .field input`, "culse two");
    await page.waitFor(`document.querySelector(${JSON.stringify(SAVE)}).getAttribute("aria-disabled") !== "true"`);
    await settled(SAVE);
    await page.click(SAVE);
    await page.waitFor(`document.querySelector(${JSON.stringify(SAVE)}).classList.contains("is-done")`);
    await sleep(2300);
    assert.equal(await quiet(), true);
    hub.reset();
  });

  test("E2E-AD-07: the current password fits the credential row at every width, is required and checked, and reveals on request", async () => {
    const ROW = ".fg.n3.long";
    const geom = () => page.eval(`
      // Page coordinates: focusing a field may scroll it into view, which moves nothing on the page itself
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.left + scrollX, r.top + scrollY, r.width, r.height].map((v) => Math.round(v * 10) / 10); };
      const q = (s) => document.querySelector(s);
      return { foot: box(q(".sheet-f")), save: box(q(${JSON.stringify(SAVE)})), row: box(q(${JSON.stringify(ROW)})), over: document.documentElement.scrollWidth - innerWidth,
        fields: [...document.querySelectorAll(".fg.n3.long .field")].map((f) => box(f)), inputs: [...document.querySelectorAll(".fg.n3.long .field input")].map((i) => i.getBoundingClientRect().height) };
    `);

    // One row of three on wide screens, stacked on a phone: never a half-empty row
    for (const w of [1440, 1080, 900, 390]) {
      hub.reset();
      await open("/admin/settings", LANG, w);
      const g = await geom();
      assert.equal(g.fields.length, 3, "username, current and new password");
      assert.ok(g.over <= 0, `no horizontal overflow at ${w}: ${g.over}`);
      assert.ok(g.inputs.every((h) => h === 32), `32px controls at ${w}: ${g.inputs}`);
      const tops = new Set(g.fields.map((f) => f[1]));
      if (w > 760) {
        assert.equal(tops.size, 1, `the three share one row at ${w}`);
        const right = Math.max(...g.fields.map((f) => f[0] + f[2]));
        assert.ok(Math.abs(right - (g.row[0] + g.row[2])) <= 1, `the row is filled to its edge at ${w}`);
      } else {
        assert.equal(tops.size, 3, `stacked at ${w}`);
        assert.ok(g.fields.every((f) => Math.abs(f[2] - g.row[2]) <= 1), "each takes the full width");
      }
    }

    // Required: a credential change without the current password sends nothing and answers at the field
    hub.reset();
    await open("/admin/settings", LANG);
    const CUR = ".fg.n3.long .field:nth-child(2)";
    await setInput(`${ROW} .field:nth-child(3) input`, "brand-new-pass");
    await page.waitFor(`document.querySelector(${JSON.stringify(SAVE)}).getAttribute("aria-disabled") !== "true"`);
    const idle = await geom();
    const sent = hub.requests.length;
    await page.click(SAVE);
    await page.waitFor(`document.querySelector(${JSON.stringify(CUR + " .lb em.err")})`);
    assert.equal(hub.requests.length, sent, "nothing is sent without the current password");
    assert.equal(await page.eval(`return document.activeElement === document.querySelector(${JSON.stringify(CUR + " input")});`), true, "focus goes to the field");
    assert.equal(await text(".sheet-f .note.err"), null, "the footer does not repeat it");
    assert.deepEqual(await geom(), idle, "the error moves nothing");

    // Wrong: refused by the hub, shown at the field once, nothing changed
    await setInput(`${CUR} input`, "not-it");
    assert.equal(await text(CUR + " .lb em.err"), null, "typing clears the message");
    await page.click(SAVE);
    await page.waitFor(`document.querySelector(${JSON.stringify(CUR + " .lb em.err")})`);
    assert.equal(hub.requests.at(-1).body.current_password, "not-it");
    assert.equal(await text(".sheet-f .note.err"), null, "the footer does not repeat it");
    assert.deepEqual(await geom(), idle, "a refusal moves nothing");
    assert.equal(await value(`${ROW} .field:nth-child(3) input`), "brand-new-pass", "the typed values stay");

    // Right: saved, both password fields emptied
    await setInput(`${CUR} input`, MOCK_PASSWORD);
    await page.click(SAVE);
    await page.waitFor("document.querySelector('.sheet-f .btn.primary.is-done')");
    assert.equal(hub.requests.at(-1).body.current_password, MOCK_PASSWORD);
    assert.equal(hub.requests.at(-1).body.new_password, "brand-new-pass");
    assert.equal(await value(`${CUR} input`), "");
    assert.equal(await value(`${ROW} .field:nth-child(3) input`), "");

    // A change that leaves the sign-in alone needs no password
    await setInput(`${SEC(1)} .field input`, "Plain title");
    await page.click(SAVE);
    await page.waitFor("document.querySelector('.sheet-f .btn.primary.is-done')");
    assert.equal("current_password" in hub.requests.at(-1).body, false);
    hub.reset();

    // Reveal toggle: type, name and pressed state follow it; the control keeps its height
    await open("/admin/settings", LANG);
    const toggle = `${CUR} .rv-b`;
    const state = () => page.eval(`
      const i = document.querySelector(${JSON.stringify(CUR + " input")}), b = document.querySelector(${JSON.stringify(toggle)});
      return { type: i.type, label: b.getAttribute("aria-label"), pressed: b.getAttribute("aria-pressed"), h: i.getBoundingClientRect().height, w: i.getBoundingClientRect().width };
    `);
    const hidden = await state();
    assert.equal(hidden.type, "password");
    assert.equal(hidden.pressed, "false");
    assert.ok(hidden.label && hidden.label.length > 1);
    await setInput(`${CUR} input`, "visible?");
    await page.click(toggle);
    await page.waitFor(`document.querySelector(${JSON.stringify(CUR + " input")}).type === "text"`);
    const shown = await state();
    assert.equal(shown.pressed, "true");
    assert.notEqual(shown.label, hidden.label, "the name says what the next press does");
    assert.equal(shown.h, 32);
    assert.equal(shown.w, hidden.w);
    assert.equal(await value(`${CUR} input`), "visible?", "the text is kept");
    await page.click(toggle);
    await page.waitFor(`document.querySelector(${JSON.stringify(CUR + " input")}).type === "password"`);

    // The same toggle on the sign-in page, at its own 36px height
    hub.setAdmin(false);
    await page.goto(`${hub.url}/login`);
    await page.waitFor("document.querySelector('.login .rv-b')");
    const login = await page.eval(`
      const i = document.querySelector(".login .rv > input");
      return { h: i.getBoundingClientRect().height, type: i.type };
    `);
    assert.equal(login.h, 36);
    await page.click(".login .rv-b");
    await page.waitFor(`document.querySelector(".login .rv > input").type === "text"`);
    hub.setAdmin(true);
  });

  test("E2E-AD-08: the node list searches, a row opens its editor, and detail and editor link to each other", async () => {
    hub.reset();
    await open("/admin/nodes", LANG);
    const rows = () => page.eval(`return document.querySelectorAll(".p9-nodes .x-node").length;`);
    const all = await rows();
    assert.ok(all >= 4);
    assert.equal(await page.eval(`return document.querySelector(".x-filter .search .input").getBoundingClientRect().height;`), 34, "the search matches the 34px group picker");

    // The same field and shortcut as the board: "/" focuses it, Escape clears it
    await page.eval(`document.body.focus(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));`);
    assert.equal(await page.eval(`return document.activeElement?.id;`), "culse-search");
    await page.eval(`document.dispatchEvent(new KeyboardEvent("keyup", { key: "/", bubbles: true }));`);
    await setInput("#culse-search", "DE-01");
    assert.equal(await rows(), 1, "an id, in any case");
    await setInput("#culse-search", "198.51.100.1");
    assert.ok((await rows()) >= 1 && (await rows()) < all, "an address");
    await setInput("#culse-search", "no-such-node");
    assert.equal(await rows(), 0);
    assert.ok(await text(".empty"), "an empty result says so");
    await page.eval(`document.querySelector("#culse-search").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));`);
    await page.waitFor(`document.querySelectorAll(".p9-nodes .x-node").length === ${all}`);
    assert.equal(await value("#culse-search"), "");

    // Clicking a row opens its editor; its own controls keep their own jobs; a text selection is not a click
    await page.eval(`
      const r = document.querySelector(".p9-nodes .x-node .x-id div span");
      const range = document.createRange(); range.selectNodeContents(r);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    `);
    await page.eval(`document.querySelector(".p9-nodes .x-node .x-id b").dispatchEvent(new MouseEvent("click", { bubbles: true }));`);
    await sleep(150);
    assert.equal(await page.eval(`return location.pathname;`), "/admin/nodes", "ending a selection does not open the row");
    await page.eval(`getSelection().removeAllRanges();`);
    await setInput("#culse-search", "de-02");
    await page.click(".p9-nodes .x-node .ip .cp");
    await sleep(150);
    assert.equal(await page.eval(`return location.pathname;`), "/admin/nodes", "copying an address does not open the row");
    await page.click(".p9-nodes .x-node .x-id b");
    await page.waitFor(`location.pathname === "/admin/nodes/de-02"`);
    await page.waitFor("document.querySelector('.pane.sheet')");

    // Editor head -> public detail, detail head -> editor; a new node has no detail to link to
    assert.equal(await page.eval(`return document.querySelector(".ph .r a:last-child")?.getAttribute("href");`), "/node/de-02");
    await page.click(".ph .r a:last-child");
    await page.waitFor(`location.pathname === "/node/de-02"`);
    await page.waitFor("document.querySelector('.detail .ph .r a')");
    assert.equal(await page.eval(`return document.querySelector(".detail .ph .r a").getAttribute("href");`), "/admin/nodes/de-02");
    assert.equal(await page.eval(`return document.querySelector(".detail .ph .r a").getBoundingClientRect().height;`), 34);
    await page.click(".detail .ph .r a");
    await page.waitFor(`location.pathname === "/admin/nodes/de-02"`);
    await open("/admin/add", LANG, 1440, ".pane.sheet, .install");
    assert.equal(await page.eval(`return !!document.querySelector(".ph .r a");`), false);

    // A visitor sees no edit link on the detail page
    hub.setAdmin(false);
    await page.goto(`${hub.url}/node/de-02`);
    await page.waitFor("document.querySelector('.detail .ph')");
    assert.equal(await page.eval(`return !!document.querySelector(".detail .ph .r");`), false);
    hub.setAdmin(true);

    // A phone keeps the head on one line without overflow
    await open("/admin/nodes", LANG, 390);
    const head = await page.eval(`
      const ph = document.querySelector(".ph").getBoundingClientRect();
      const kids = [...document.querySelector(".ph").children].map((c) => c.getBoundingClientRect());
      return { h: ph.height, tops: kids.map((k) => Math.round(k.top)), over: document.documentElement.scrollWidth - innerWidth, search: document.querySelector(".x-filter .search").getBoundingClientRect().width };
    `);
    assert.ok(head.h >= 34 && head.h <= 40, JSON.stringify(head));
    assert.ok(head.over <= 0, `no overflow: ${JSON.stringify(head)}`);
    assert.ok(head.search >= 110, `the search stays usable: ${head.search}`);
  });

  test("E2E-AD-08b: node details distinguish an idle disk from missing or stale live metrics", async () => {
    hub.reset();
    const labels = LANG === "en" ? ["Processes", "Disk read", "Disk write"] : ["进程数", "磁盘读取", "磁盘写入"];
    const metrics = async (id) => {
      await open(`/node/${id}`, LANG, 390, ".detail .kv");
      const rows = await page.eval(`return Object.fromEntries([...document.querySelectorAll(".detail .kv dt")].map((dt) => [dt.textContent, dt.nextElementSibling.textContent.trim()]));`);
      return labels.map((key) => rows[key]);
    };
    assert.deepEqual(await metrics("de-01"), ["123", "0B/s", "2.00KiB/s"]);
    assert.deepEqual(await metrics("de-02"), ["—", "—", "—"], "old agent");
    assert.deepEqual(await metrics("au-01"), ["—", "—", "—"], "offline node");
  });

  test("E2E-AD-09: the calendar is one tab stop and moves by day, week and month from the keyboard", async () => {
    hub.reset();
    await open("/admin/nodes/de-01", LANG);
    const press = (key) => page.eval(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));`);
    const cursor = () => page.eval(`
      const a = document.activeElement;
      return { day: a.closest(".cal-g") ? a.textContent : null, title: document.querySelector(".cal-t")?.textContent, stops: document.querySelectorAll(".cal-g button[tabindex='0']").length };
    `);
    const input = ".date input.input";
    assert.equal(await value(input), "2027-06-15");
    await page.click(".date .date-b");
    await page.waitFor("document.activeElement.closest('.cal-g')");
    let c = await cursor();
    assert.equal(c.day, "15", "focus starts on the date shown");
    assert.equal(c.stops, 1, "the grid is a single tab stop");
    const title0 = c.title;

    await press("ArrowRight");
    await page.waitFor(`document.activeElement.textContent === "16"`);
    await press("ArrowDown");
    await page.waitFor(`document.activeElement.textContent === "23"`);
    await press("ArrowUp");
    await page.waitFor(`document.activeElement.textContent === "16"`);
    await press("ArrowLeft");
    await page.waitFor(`document.activeElement.textContent === "15"`);
    assert.equal((await cursor()).title, title0, "moving inside the month keeps the month");

    // Over the month's end the grid turns the page and keeps focus on the cursor
    await press("ArrowDown");
    await page.waitFor(`document.activeElement.textContent === "22"`);
    await press("ArrowDown");
    await page.waitFor(`document.activeElement.textContent === "29"`);
    await press("ArrowDown");
    await page.waitFor(`document.activeElement.textContent === "6" && document.querySelector(".cal-t").textContent !== ${JSON.stringify(title0)}`);
    await press("PageUp");
    await page.waitFor(`document.activeElement.textContent === "6" && document.querySelector(".cal-t").textContent === ${JSON.stringify(title0)}`);
    await press("PageDown");
    await page.waitFor(`document.activeElement.textContent === "6" && document.querySelector(".cal-t").textContent !== ${JSON.stringify(title0)}`);
    // 2027-07-06 is a Tuesday: Home is Monday the 5th, End Sunday the 11th
    await press("Home");
    await page.waitFor(`document.activeElement.textContent === "5"`);
    await press("End");
    await page.waitFor(`document.activeElement.textContent === "11"`);
    assert.equal((await cursor()).stops, 1);

    // Enter picks the day under the cursor and closes the calendar
    await page.eval(`document.activeElement.click();`);
    await page.waitFor(`!document.querySelector(".cal")`);
    assert.equal(await value(input), "2027-07-11");

    // A month end is clamped, not skipped: Jan 31 + PageDown lands on the last day of February
    await sleep(200); // the pick's own follow-up render must be over before typing over it
    await page.eval(`document.querySelector(".date input.input").focus();`);
    await setInput(input, "2027-01-31");
    await sleep(100); // the draft is state: let it render before Enter commits it
    await page.eval(`document.querySelector(".date input.input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));`);
    await page.waitFor(`document.querySelector(".date input.input").value === "2027-01-31"`);
    await page.click(".date .date-b");
    await page.waitFor(`document.activeElement.closest('.cal-g') && document.activeElement.textContent === "31"`);
    await press("PageDown");
    await page.waitFor(`document.activeElement.textContent === "28" && document.querySelector(".cal-t").textContent !== ${JSON.stringify(title0)}`);
    // Escape closes, and focus returns to the button that opened it
    await page.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));`);
    await page.waitFor(`!document.querySelector(".cal")`);
    assert.equal(await page.eval(`return document.activeElement.classList.contains("date-b");`), true);
    // Mouse use still works: the header's buttons turn the page without taking focus into the grid
    await page.click(".date .date-b");
    await page.waitFor("document.querySelector('.cal')");
    await page.click(".cal-h button[aria-label]:nth-of-type(2)");
    assert.equal(await page.eval(`return !!document.activeElement.closest(".cal-g");`), false, "paging by mouse keeps the focus where it was");
  });

  test("E2E-AD-05b: on a phone the idle footer keeps delete, reissue and save on one line", async () => {
    hub.reset();
    await open("/admin/nodes/de-01", LANG, 390);
    const r = await page.eval(`
      const q = (s) => document.querySelector(s).getBoundingClientRect();
      const f = q(".sheet-f"), d = q(".sheet-f .arm-g > .arm-w:nth-child(1) .arm"), i = q(".sheet-f .arm-g > .arm-w:nth-child(2) .arm"), v = q(${JSON.stringify(SAVE)});
      return { foot: [f.left, f.right, f.height], d: [d.left, d.right, d.top, d.height], i: [i.left, i.right, i.top, i.height], v: [v.left, v.right, v.top, v.height], over: document.documentElement.scrollWidth - innerWidth,
        labels: [...document.querySelectorAll(".sheet-f .arm .swap-a")].map((e) => e.scrollWidth <= e.clientWidth + 1) };
    `);
    assert.ok(r.over <= 0, `no horizontal overflow: ${r.over}`);
    assert.equal(r.d[2], r.i[2], "delete and reissue share a line");
    assert.equal(r.d[2], r.v[2], "and so does save");
    assert.ok(r.d[1] <= r.i[0] && r.i[1] <= r.v[0] && r.v[1] <= r.foot[1], `side by side without overlap: ${JSON.stringify(r)}`);
    assert.equal(r.d[3], 34);
    assert.equal(r.i[3], 34);
    await page.click(".arm-g .arm");
    await page.waitFor("document.querySelector('.arm-g .arm.armed') && document.querySelector('.sheet-f .note[aria-live]')");
    assert.equal(await page.eval(`return document.querySelector(".arm-g .arm.armed")?.offsetHeight;`), 34,
      "showing a hint must not hide the confirmation button");
    await page.click(".ph h1");
    hub.reset();
  });

  test("E2E-AD-06b: on a phone the held row keeps its height and its buttons in place", async () => {
    hub.reset();
    const geometry = () => page.eval(`
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10); };
      const q = (s) => document.querySelector(s);
      return { foot: box(q(".sheet-f")), save: box(q(${JSON.stringify(SAVE)})), over: document.documentElement.scrollWidth - innerWidth };
    `);
    await open("/admin/nodes/de-01", LANG, 390);
    await setInput(`${SEC(1)} .field:nth-child(2) input`, "Probe node");
    await page.waitFor(`document.querySelector(${JSON.stringify(SAVE)}).getAttribute("aria-disabled") !== "true"`);
    await page.waitFor(`(() => { const ev = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(ev); return ev.defaultPrevented; })()`);
    const g0 = await geometry();
    await page.click(".nav a[href='/admin/alerts']");
    await page.waitFor("document.querySelector('.sheet-f .note.held')");
    const g1 = await geometry();
    for (const k of ["foot", "save"]) assert.deepEqual(g1[k], g0[k], `${k} stays on a phone`);
    assert.ok(g1.over <= 0, `no horizontal overflow: ${g1.over}`);
    const parts = await page.eval(`
      const r = (s) => { const b = document.querySelector(s).getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom }; };
      const note = document.querySelector(".sheet-f .note");
      return { note: r(".sheet-f .note"), discard: r(".sheet-f > .discard"), save: r(${JSON.stringify(SAVE)}), clipped: note.scrollWidth > note.clientWidth + 1 || note.scrollHeight > note.clientHeight + 1, dim: [note.scrollWidth, note.clientWidth, note.scrollHeight, note.clientHeight, note.textContent] };
    `);
    assert.ok(parts.note.r <= parts.discard.l + 0.5 && parts.discard.r <= parts.save.l + 0.5, `the row's parts sit side by side: ${JSON.stringify(parts)}`);
    assert.equal(parts.clipped, false, `the question fits in its slot: ${JSON.stringify(parts)}`);
    hub.reset();
  });
});

void MOCK_PASSWORD;
