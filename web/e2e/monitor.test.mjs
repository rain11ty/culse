/** Exercise the public summary and the new management flows against a loopback-only hub. */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { launchBrowser } from "./cdp.mjs";
import { startMockHub } from "./mock-hub.mjs";

let page, hub;
const languages = (process.env.CULSE_E2E_LANGS || "zh,en").split(",");
const wait = n => new Promise(resolve => setTimeout(resolve,n));
const el = selector => `document.querySelector(${JSON.stringify(selector)})`;
const find = selector => page.waitFor(el(selector));
const click = async selector => { await find(selector); await page.click(selector); };
const text = selector => page.eval(`return ${el(selector)}?.textContent.trim();`);
const input = (selector, value) => page.eval(`
  const input = ${el(selector)};
  if (!input) throw Error("Missing input " + ${JSON.stringify(selector)});
  input.value = ${JSON.stringify(value)};
  input.dispatchEvent(new Event("input", {bubbles:true}));
`);
const select = async (selector, n) => {
  await click(selector);
  await click(`.sel-m [role="option"]:nth-child(${n})`);
};
const checkWidth = async () => {
  const [content,width] = await page.eval("return [document.documentElement.scrollWidth,innerWidth]");
  assert.ok(content <= width, `horizontal overflow ${content} > ${width}`);
};
const expectCount = (selector,n) => page.waitFor(`document.querySelectorAll(${JSON.stringify(selector)}).length === ${n}`);
const write = (path) => {
  const sent = hub.requests.at(-1);
  assert.equal(sent?.path,path);
  return sent.body;
};
before(async () => {
  hub = await startMockHub();
  page = await launchBrowser();
});
after(async () => {
  if (page) await page.close();
  if (hub) await hub.close();
});
for (const lang of languages) describe(`node monitoring [${lang}]`, () => {
  async function open(path, ready, width=1280, base=hub.url) {
    hub.setAdmin(path.startsWith("/admin"));
    await page.setViewport(width,width <= 480 ? 820 : 960,1);
    await page.goto(base);
    await page.eval(`localStorage.clear();localStorage.setItem("culse.lang",${JSON.stringify(lang)})`);
    await page.goto(base + path);
    await find(ready);
    await wait(80);
  }

  test("statistics opened after a minute rollover label their own window and leave the snapshot fixed", async () => {
    hub.reset();
    await open("/node/de-01",".t10-plot",390);
    await click(".t10-sample-button");
    const original = await text(".t10-samples caption");
    for (let i=0; i<31; ++i) hub.pushTick(); // cross a whole minute at two seconds per frame
    await click(".t10-samples > .seg button:nth-of-type(2)");
    await find(".t10-stats");
    assert.equal(await text(".t10-answered"),"432");
    await find(".t10-window-note");
    await click(".t10-samples > .seg button:first-of-type");
    assert.equal(await text(".t10-samples caption"), original);
  });

  test("percentiles state sample size and flag estimates from very few replies", async () => {
    hub.reset();
    await open("/node/de-02",".t10-plot",320);
    await click(".t10-time .seg button:first-of-type");
    await page.waitFor("localStorage.getItem('culse.latency.range')==='1h'");
    await click(".t10-sample-button");
    await click(".t10-samples > .seg button:nth-of-type(2)");
    await find(".t10-low-count");
    assert.equal(await text(".t10-stats tbody tr:last-child .t10-answered"), "9");
    await checkWidth();
  });

  test("inspection uses exact statistics, aligned comparisons and stable chart height", async () => {
    hub.reset();
    await open("/node/de-01",".t10-plot",390);
    const height = () => page.eval("return document.querySelector('.net-pane').offsetHeight");
    const base = await height();
    await click(".t10-sample-button");
    await click(".t10-samples > .seg button:nth-of-type(2)");
    await find(".t10-stats");
    assert.match(await text(".t10-stats"),/169\.4/);
    assert.equal(await text(".t10-stats tbody tr:first-child .t10-answered"), "432");
    assert.equal(await text(".t10-stats tbody tr:last-child .t10-answered"), "429");
    assert.ok(!await page.eval("return !!document.querySelector('.t10-low-count')"));
    assert.equal(await height(),base);
    await click(".t10-samples > .seg button:nth-of-type(3)");
    await find(".t10-choice");
    await click(".t10-peers .seg button:nth-of-type(3)");
    await page.eval(`
      const [a,b] = document.querySelectorAll('.t10-choice select');
      const other = [...b.options].find(o => !o.disabled && o.value && o.value !== a.value);
      if (!other) throw Error('no third peer');
      b.value=other.value;
      b.dispatchEvent(new Event('change',{bubbles:true}));
    `);
    await click(".t10-choice .btn");
    await expectCount(".comparing .t10-stroke",3);
    await expectCount(".comparing .t10-loss-note span",3);
    assert.match(await text(".comparing .t10-loss-note"), /%/);
    assert.equal(await height(),base);
    for (const w of [320,390,768,1024,1440]) {
      await page.setViewport(w,870,1);
      await checkWidth();
      assert.ok(await page.eval("const n=document.querySelector('.t10-legend'); return n.scrollWidth <= n.clientWidth+1"));
      assert.ok(await page.eval(`const n=document.querySelector('.comparing .t10-loss-note');
        return n.offsetWidth > 0 && n.parentElement.scrollWidth <= n.parentElement.clientWidth + 1 &&
          [...n.children].every(c => c.scrollWidth <= c.clientWidth+1);`), "numbered loss labels fit at "+w);
    }
    await click(".t10-zoom");
    await expectCount(".t10-large .t10-stroke",3);
    await expectCount(".t10-large .t10-loss-note span",3);
    await click(".t10-large .t10-legend-key.lane1");
    await expectCount(".t10-large .t10-stroke",1);
    await click(".t10-large .t10-zoom");
    await expectCount(".t10-large",0);
    await expectCount(".comparing .t10-stroke",1);
    await click(".t10-exit");
    await expectCount(".t10-stroke",3);
    await click(".t10-time .seg button:first-of-type");
    await page.waitFor("localStorage.getItem('culse.latency.range')==='1h'");
    await click(".charts-h .seg button:nth-of-type(3)");
    await page.waitFor("localStorage.getItem('culse.resources.range')==='7d'");
    await page.goto(hub.url+"/node/de-02");
    await find(".t10-time .seg button:first-of-type[aria-checked=true]");
    await find(".charts-h .seg button:nth-of-type(3)[aria-checked=true]");
  });

  test("a minute rollover refreshes only the older rolling comparison window", async () => {
    hub.reset();
    await open("/node/de-01",".t10-plot");
    await click(".t10-sample-button");
    await click(".t10-samples > .seg button:nth-of-type(3)");
    await find(".t10-choice");
    await page.eval(`
      const realFetch = window.fetch.bind(window);
      window.plots = [];
      window.fetch = async (url, init) => {
        const res = await realFetch(url, init);
        if (!url.includes("range=p24h")) return res;
        window.plots.push(url);
        if (window.plots.length !== 1) return res;
        const data = await res.json();
        return Response.json({...data, start:data.start-60, end:data.end-60});
      };
    `);
    await click(".t10-choice .btn");
    await page.waitFor("window.plots.length >= 2 && document.querySelector('.comparing .t10-stroke, .comparing .t10-blank')");
    const calls = await page.eval("return window.plots");
    assert.deepEqual(calls,[calls[0],calls[1],calls[0]]);
    await expectCount(".comparing .t10-stroke",2);
  });

  test("filtering during a pending journal return discards saved rows and cursor", async () => {
    hub.reset();
    await open("/admin/nodes/de-01/events",".r7-event");
    await click(".r7-jfoot button:nth-child(2)");
    await expectCount(".r7-event",10);
    await click(".r7-event");
    await click(".r7-story a");
    await find(".inspect-time");
    await page.eval(`
      const realFetch = window.fetch.bind(window);
      window.fetch = (url, init) => {
        if (url.startsWith("/api/admin/nodes/events?")) {
          const q = new URL(url, location.href).searchParams;
          if (!q.get("kind")) return new Promise((_,reject) =>
            init.signal.addEventListener("abort", () => reject(init.signal.reason), {once:true}));
          window.journalBefore = q.get("before");
        }
        return realFetch(url, init);
      };
    `);
    await click(".detail .bk");
    await find(".r7-story");
    await click(".r7-tabs button:nth-of-type(4)");
    await page.waitFor("window.journalBefore !== undefined");
    assert.equal(await page.eval("return window.journalBefore"), "0");
    await expectCount(".r7-event",4);
    await expectCount(".r7-story",0);
  });

  test("inspection keeps the selected board card in memory and restores the event source", async () => {
    hub.reset();
    await open("/",".nc");
    await input("#culse-search","de-01");
    await expectCount(".nc",1);
    await click(".nc");
    await find(".t10-plot");
    await click(".detail .bk");
    await find(".nc");
    await expectCount(".nc",1);
    assert.equal(await page.eval('return document.querySelector("#culse-search").value'),"de-01");
    await open("/admin/nodes/de-01/alerts",".r7-event");
    await click(".r7-event");
    await click(".r7-story a");
    await find(".inspect-time");
    assert.match(await page.eval("return location.search"),/^\?at=\d+$/);
    await click(".t10-time .seg button:nth-of-type(2)");
    await click(".inspect-time button");
    hub.pushTick(1);
    await wait(170);
    assert.equal(await page.eval("return location.search"),"");
    await find(".t10-time .seg button:nth-of-type(2)[aria-checked=true]");
    await click(".detail .bk");
    await find(".r7-story");
    await checkWidth();
  });

  test("quota forecast stays on one line and disappears when metrics go stale", async () => {
    hub.reset();
    const today = Math.floor(Date.now()/86400000)*86400;
    hub.setNode("de-01", { online:true, metric_age_sec:0, cycle_quota_gb:100, cycle_used_bytes:78*2**30,
      forecast_day:today, forecast_days:4, reset_day:1 });
    await open("/node/de-01",".scope-forecast",320);
    assert.match(await text(".scope-forecast"), lang === "zh" ? /预计.*用尽/ : /Empty by/);
    assert.match(await page.eval('return document.querySelector(".scope-forecast").title'), /4.*UTC/);
    for (const w of [320,390,768,1024,1440]) {
      await page.setViewport(w,880,1);
      await checkWidth();
      assert.ok(await page.eval('const s=document.querySelector(".scope-forecast");return s.offsetWidth>0 && s.parentElement.scrollWidth<=s.parentElement.clientWidth+1;'));
    }
    hub.setNode("de-01",{metric_age_sec:11});
    hub.pushTick();
    await expectCount(".scope-forecast",0);
    assert.ok(await text(".scope-used"));
  });

  test("today, price and expiry share a baseline even with partial traffic", async () => {
    hub.reset();
    hub.showOnly(["de-01","de-02"]);
    const billing = {price:45,currency:"CAD",bill_cycle:"year",expires_at:"2027-06-15",
      today_rx_bytes:36.3*1024**3,today_tx_bytes:1024**3};
    hub.setNode("de-01",{...billing,today_incomplete:true});
    hub.setNode("de-02",{...billing,today_incomplete:false});
    await open("/",".nc-bill .f6-price",1248);
    await expectCount(".f6-foot",2);
    assert.equal(await text(".f6-price"),lang==="zh" ? "CA$45/年" : "CA$45/yr");
    for (const width of [1440,1248,390,320]) {
      await page.setViewport(width,910,1);
      const rows = await page.eval(`
        await document.fonts.ready;
        return ["de-01","de-02"].map(id => {
          const el = document.querySelector('a[href="/node/'+id+'"] .f6-foot');
          el.scrollIntoView({block:"center"});
          const today = el.querySelector(".f6-today");
          const baseline = part => {
            const mark = document.createElement("i");
            mark.style.cssText="display:inline-block;height:0;width:0;vertical-align:baseline";
            part.append(mark);
            const y = mark.getBoundingClientRect().y - el.getBoundingClientRect().y;
            mark.remove();
            return y;
          };
          const price = el.querySelector(".f6-price"), expiry = el.querySelector(".f6-expiry");
          const ys = [today.firstElementChild, today.querySelector("b"), price, expiry].map(baseline);
          return {ys, tip:today.title, value:today.textContent, h:el.getBoundingClientRect().height,
            fits:[el,today,price,expiry].every(n=>n.scrollWidth<=n.clientWidth+1),
            separator:getComputedStyle(expiry,"::before").content};
        });`);
      for (const row of rows) {
        assert.ok(row.fits,`footer overflow at ${width}`);
        assert.notEqual(row.separator,"none");
        assert.ok(Math.max(...row.ys)-Math.min(...row.ys)<0.5,`footer baselines ${row.ys} at ${width}`);
        assert.match(row.value,/37\.3 GiB/);
        assert.doesNotMatch(row.value,/\*/);
      }
      assert.equal(rows[0].h,rows[1].h);
      assert.deepEqual(rows[0].ys,rows[1].ys);
      assert.notEqual(rows[0].tip,rows[1].tip);
      await checkWidth();
    }
    await expectCount(".f6-foot .today-partial",1);
    await expectCount(".f6-foot sup, .today-row sup",0);
  });

  test("card billing separates price from expiry only when both are shown", async () => {
    hub.reset();
    hub.showOnly(["de-01","de-02","de-03"]);
    hub.setNode("de-01",{price:45,currency:"CAD",bill_cycle:"once",expires_at:""});
    hub.setNode("de-02",{price:0,expires_at:"2027-06-15"});
    hub.setNode("de-03",{price:0,expires_at:""});
    await open("/",".f6-price",320);
    await expectCount(".f6-price",1);
    await expectCount(".f6-expiry",1);
    assert.equal(await text(".f6-price"),lang==="zh" ? "CA$45 一次性" : "CA$45 one-time");
    assert.equal(await page.eval('return getComputedStyle(document.querySelector(".f6-expiry"),"::before").content'),"none");
    await checkWidth();
  });

  test("group, label, region, search and status share a cost scope, every card keeps three lanes", async () => {
    hub.reset();
    hub.setNode("de-01", {group:"Atlas",tags:["North"],public_labels:true,price:45,currency:"CAD",bill_cycle:"year"});
    hub.setNode("de-02", {group:"Atlas",tags:["South"],public_labels:true,price:0});
    hub.setNode("de-03", {group:"PrivateGroup",tags:["NoLeak"],public_labels:false});
    await open("/",".nc");
    const heights = await page.eval(`return [...new Set(Array.from(document.querySelectorAll('.nc'),n=>n.offsetHeight))]`);
    assert.equal(heights.length,1);
    assert.equal(await page.eval(`return [...document.querySelectorAll('.nc')].every(n =>
      n.querySelectorAll('.pings .k').length===3 && n.querySelector('.f6-today'));`),true);
    assert.doesNotMatch(await text(".x-group"), /PrivateGroup/);
    await click(".x-group .sel-b");
    const position = await page.eval(`return [...document.querySelectorAll('.sel-m li')].findIndex(n=>n.innerText==='Atlas')+1`);
    assert.ok(position>0);
    await click(`.sel-m li:nth-child(${position})`);
    await expectCount(".nc",2);
    await click(".a4-list button");
    await input("#culse-search","north");
    await expectCount(".nc",1);
    assert.match(await text(".f6-scope small"), /1\//);
    assert.match(await text(".a5-money b"), /210\.15/);
    await click('[data-filter="offline"]');
    await find(".f6-noresult");
    assert.equal(await text(".a5-money"),undefined);
    await click(".f6-clear");
    await expectCount(".nc",21);
    assert.equal(await page.eval(`return document.querySelector("#culse-search").value`),"");
    await checkWidth();
  });

  test("mixed currencies show a cached quote or dashes and never substitute a partial amount", async () => {
    hub.reset();
    hub.showOnly(["de-01","de-02"]);
    hub.setNode("de-01",{price:12,currency:"CNY",bill_cycle:"month"});
    hub.setNode("de-02",{price:45,currency:"CAD",bill_cycle:"year"});
    hub.setSite({fx:{CAD:4.5,cached:true,date:"2026-12-21"}});
    await open("/",".f6-rate.f6-warn");
    assert.match(await text(".a5-money b"),/214\.50/);
    assert.match(await text(".f6-rate"),/12\/21/);
    hub.setSite({fx:undefined});
    hub.pushTick();
    await page.waitFor(`document.querySelector(".a5-money b")?.textContent==="—"`);
    await input("#culse-search","de-01");
    await expectCount(".nc",1);
    assert.match(await text(".a5-money b"),/12\.00/);
    assert.equal(await text(".f6-rate"),undefined);
  });

  test("private addresses can be omitted from the list and decimal quotas round-trip", async () => {
    hub.reset();
    await open("/admin/nodes", ".p9-ident .ip",390);
    await click(".mask-address");
    await expectCount(".p9-ident .ip",0);
    assert.doesNotMatch(await text(".p9-nodes"),/198\.51\.100\./);
    await checkWidth();
    await page.goto(hub.url + "/admin/nodes");
    await find(".mask-address[aria-pressed=true]");
    await expectCount(".p9-ident .ip",0);
    await click(".mask-address");
    await find(".p9-ident .ip");
    await open("/admin/nodes/de-02",".quota-option",390);
    const field = ".sheet .sec:nth-of-type(3) .combo";
    await input(field+" input", "1000");
    await select(field+" .sel-b", 3);
    await click(".quota-option .sw");
    assert.match(await text(".quota-option"),/931\.32 GiB/);
    await click(".sheet-f .primary");
    await find(".sheet-f .primary.is-done");
    const body=write("/api/admin/nodes");
    assert.equal(body.traffic_quota_gb,1000);
    assert.equal(body.quota_decimal,true);
    assert.equal(body.full_alert,true);
    await page.goto(hub.url+"/admin/nodes/de-02");
    await find(".quota-option .sw[aria-checked=true]");
    assert.match(await text(field),/TB/);
    assert.equal(await page.eval(`return ${el(field+" input")}.value`),"1");
    await checkWidth();
  });

  test("a node can use inbound billing, two acknowledged links, selected probes and independent limits", async () => {
    hub.reset();
    await open("/admin/nodes/de-01",".x-fold");
    const labels = ".fg:has([list=node-groups])", traffic = ".sheet .sec:nth-of-type(3)";
    await input("[list=node-groups]","Edge");
    await input(labels+" .field:nth-child(2) input","ACME acme，低价");
    await click(labels+" .sw");
    await select(traffic+" .field:nth-child(3) .sel-b",3);
    await click(traffic+" .x-inline .seg button:nth-of-type(2)");
    await click(".x-nets input");
    await click(".x-nets .x-check:nth-of-type(2) input");
    await click(".sheet-f .primary");
    await find(".sheet-f .note.err");
    assert.equal(hub.requests.length,0);
    await click(".x-nets .x-check:last-child input");
    await click(".x-fold .x-disclosure");
    await click(".x-fold .x-ticks input");
    await click(".x-fold + .x-fold .x-disclosure");
    await click(".x-fold + .x-fold .seg button:nth-of-type(2)");
    await input(".x-fold input[name=cpu_warn_pct]","85");
    await input(".x-fold input[name=disk_warn_pct]","0");
    await click(".sheet-f .primary");
    await find(".sheet-f .primary.is-done");
    const body = write("/api/admin/nodes");
    assert.equal(body.billing_mode,"inbound");
    assert.deepEqual(body.interfaces,["eth0","eth1"]);
    assert.deepEqual(body.probe_ids,[2,3,4]);
    assert.deepEqual(body.overrides,{cpu_warn_pct:85,disk_warn_pct:0});
    assert.equal(body.group,"Edge");
    assert.deepEqual(body.tags,["ACME","低价"]);
    assert.equal(body.public_labels,false);
    await open("/admin/nodes/de-01/rules",".x-fold input[name=cpu_warn_pct]",390);
    assert.equal(await page.eval("return document.querySelector('input[name=cpu_warn_pct]').value"),"85");
    await checkWidth();
    await open("/admin/nodes/de-02",".x-fold",390);
    assert.ok(await page.eval(`return ${el(traffic+" .x-inline .seg button:nth-of-type(2)")}.disabled`));
  });

  test("batch preview makes no writes and applies just the visible selection", async () => {
    hub.reset();
    await open("/admin/nodes",".x-node",390);
    await click(".x-heading .r button");
    await input("#culse-search","de-01");
    await expectCount(".x-node",1);
    await click(".x-filter .x-check input");
    await input("[list=node-groups]","West");
    await input(".fg.n3 .field:nth-child(2) input","fast FAST");
    await click(".sheet-f .primary");
    await expectCount(".x-diff",1);
    assert.equal(hub.requests.length,0);
    await checkWidth();
    await click(".sheet-f .primary");
    // The preview closes on POST acknowledgement. The refreshed node arrives separately.
    await page.waitFor("!document.querySelector('.x-diff') && document.querySelector('.x-id')?.textContent.includes('West')");
    assert.deepEqual(write("/api/admin/nodes/batch"),{ids:["de-01"],group:"West",add_tags:["fast"]});
    assert.equal(hub.requests.length,1);
  });

  test("DNS errors are shown in the admin editor and cleared when the address changes", async () => {
    hub.reset();
    hub.setNode("de-01",{online:true,metric_age_sec:0,pings:[{target_id:1,rtt_ms:0,ok:false,error:"dns"}]});
    await open("/admin/settings","#probe-1",390);
    await click("#probe-1");
    const warning = "#probe-editor .x-tip.warn";
    await find(warning);
    assert.match(await text(warning),lang === "zh" ? /域名解析失败/ : /DNS lookup failed/);
    await input("#probe-editor [spellcheck=false]","another.example");
    await expectCount(warning,0);
    await click("#probe-editor .x-save button.btn:nth-last-of-type(2)");
    await page.waitFor("!document.querySelector('#probe-editor')");
  });

  test("ICMP has no TCP port and requires a deliberate scope", async () => {
    hub.reset();
    await open("/admin/settings",".p9-line",390);
    await click(".p9-controls .seg button:nth-of-type(3)");
    await click(".x-heading .r button");
    await input("#probe-editor .field input","Local ping");
    await input("#probe-editor [spellcheck=false]","example.org");
    await expectCount("#probe-editor input[type=number]",1);
    await click("#probe-editor [type=submit]");
    await find("#probe-editor .note.err");
    assert.equal(hub.requests.length,0);
    // The second connected node is a legacy agent. No silent downgrade.
    const legacy = "#probe-editor .x-ticks label:nth-of-type(2) input";
    await click(legacy);
    await click("#probe-editor [type=submit]");
    await page.waitFor('document.querySelector("#probe-editor .note.err")?.textContent.includes("DE Node 2")');
    assert.equal(hub.requests.length,0);
    await click(legacy);
    await click("#probe-editor .x-ticks input");
    await click("#probe-editor [type=submit]");
    await page.waitFor("!document.querySelector('#probe-editor')");
    const p = write("/api/admin/pings").targets.at(-1);
    assert.equal(p.protocol,"icmp");
    assert.equal(p.port,0);
    assert.deepEqual(p.ids,["de-01"]);
    assert.equal(p.scope,"only");
    await checkWidth();
  });

  test("a concurrent assignment edit leaves the stale draft visible and the server unchanged", async () => {
    hub.reset();
    hub.setSite({ nodes_revision: 400 });
    await open("/admin/nodes/de-01",".x-fold");
    await input("[list=node-groups]","First");
    await click(".sheet-f .primary");
    await page.waitFor('!document.querySelector(".sheet-f .note.err")');
    await wait(180);
    assert.equal(write("/api/admin/nodes").if_revision,400);
    hub.setSite({ nodes_revision: 402 });
    hub.setNode("de-01",{ group: "Other" });
    hub.pushTick();
    await input("[list=node-groups]","Second");
    await click(".sheet-f .primary");
    await find(".sheet-f .note.err");
    assert.equal(write("/api/admin/nodes").if_revision,401);
    assert.equal(await page.eval('return document.querySelector("[list=node-groups]").value'),"Second");
    const remote = await fetch(hub.url+"/api/state").then(r => r.json());
    assert.equal(remote.nodes.find(n => n.id === "de-01").group,"Other");
    // Return to the local baseline before navigating away from the draft.
    await input("[list=node-groups]","First");
    await wait(80);
  });

  test("quality confirmation, expiry offsets and a preserved global rule save atomically", async () => {
    hub.reset();
    const network = ".r7-entry:has(#rule-network)";
    const save = ".r7-sheet .sheet-f .primary";
    await open("/admin/alerts",network,390);
    await click(network+" .sw");
    await click(network+" .r7-disclose");
    await input("#rule-network input[max='10']",1);
    await click(save);
    await find(".r7-sheet .note.err");
    assert.equal(hub.requests.length,0);
    await input("#rule-network input[max='10']",4);
    await input("#rule-network input[max='5000']",0);
    await click("#rule-network .r7-chip:nth-child(3)");
    await click(".r7-entry:has(#rule-renewal) .r7-disclose");
    await click("#rule-renewal .r7-chip:nth-child(4)");
    await input("#rule-renewal input[max='365']",14);
    await input("#rule-renewal input[max='23']",8);
    await click(save);
    await find(".r7-sheet .primary.is-done");
    const body = write("/api/admin/settings");
    assert.equal(body.network_enabled,true);
    assert.equal(body.network_count,4);
    assert.equal(body.network_mask,3);
    assert.equal(body.network_ms,0);
    assert.deepEqual(body.renewal_days,[14,7,3,1,0]);
    assert.equal(body.renewal_hour,8);
    await open("/admin/alerts",network,320);
    assert.equal(await page.eval(`return ${el(network+" .sw")}.getAttribute('aria-checked')`),"true");
    await click(network+" .r7-disclose");
    assert.equal(await page.eval("return document.querySelector('#rule-network input').value"),"4");
    await input("#rule-network input[max='10']",7);
    await click(".r7-sheet .sheet-f .ghost");
    assert.equal(hub.requests.length,1);
    await click(network+" .r7-disclose");
    assert.equal(await page.eval("return document.querySelector('#rule-network input').value"),"4");
    await checkWidth();
  });

  test("the admin timeline expands one event, pages and keeps the event filter across periods", async () => {
    hub.reset();
    await open("/admin/nodes/de-01/alerts",".r7-event");
    await expectCount(".hb-strip i",30);
    await expectCount(".hb-measures dd",4);
    await expectCount(".r7-event",5);
    await click(".r7-event");
    assert.match(await text(".r7-story"),/TCPing × 3/);
    await click(".r7-jfoot button:nth-child(2)");
    await expectCount(".r7-event",10);
    await expectCount(".r7-state.err",1);
    hub.recoverIncident();
    await page.eval('document.dispatchEvent(new Event("visibilitychange"))');
    await expectCount(".r7-state.err",0);
    await expectCount(".r7-event",10);
    await click(".r7-jfoot button");
    await expectCount(".r7-event",5);
    await click(".r7-tabs button:nth-of-type(3)");
    await expectCount(".r7-event",4);
    await click(".hb-admin .seg button:nth-of-type(2)");
    await expectCount(".hb-strip i",7);
    await expectCount(".r7-event",4);
    assert.equal(await page.eval(`return [...document.querySelectorAll('.r7-detail')].every(d=>d.textContent.includes("TCPing"))`),true);
    await click(".ph .bk");
    await find(".r7-sheet");
    assert.equal(await page.eval("return location.pathname"),"/admin/alerts");
    await open("/admin/nodes/de-01/events",".r7-event",320);
    await select(".r7-sel .sel-b",4);
    await expectCount(".r7-event",4);
    assert.match(await text(".r7-detail"),/80%/);
    await click(".r7-event");
    assert.match(await text(".r7-story"),/94%/);
    assert.match(await text(".r7-story"),lang === "zh" ? /节点阈值 · 全局持续时间/ : /Node threshold · Global duration/);
    await checkWidth();
  });

  test("live unit changes do not resize the sparklines or move the rest of the page", async () => {
    const fast = { rx_bps: 1023 * 1024 ** 2, tx_bps: 1011 * 1024 ** 2, cpu: 100, ram_pct: 100,
      tcp: 123456, udp: 123456, total_rx_bytes: 1023 * 1024 ** 4, total_tx_bytes: 1022 * 1024 ** 4 };
    const idle = { rx_bps: 1, tx_bps: 0, cpu: 1, ram_pct: 9, tcp: 1, udp: 2, total_rx_bytes: 0, total_tx_bytes: 1 };
    const check = async (path, ready, width, selectors) => {
      hub.reset();
      hub.showOnly(["de-01"]);
      hub.setNode("de-01",fast);
      await open(path,ready,width);
      await page.eval(`
        await document.fonts.ready;
        const keys = ${JSON.stringify(selectors)};
        const measure = () => keys.map(k => {
          const { x, y, width, height } = document.querySelector(k).getBoundingClientRect();
          return [x, y + scrollY, width, height];
        });
        const initial = measure();
        // A final-state comparison would miss a wobble during the 650ms number animation.
        window.liveShift = [];
        function frame() {
          measure().forEach((r,i) => {
            if (r.some((v,j) => Math.abs(initial[i][j] - v) > .5) && !window.liveShift.includes(keys[i])) {
              window.liveShift.push(keys[i]);
            }
          });
          window.liveFrame = requestAnimationFrame(frame);
        }
        frame();
      `);
      try {
        for (const sample of [idle,fast]) {
          hub.setNode("de-01",sample);
          hub.pushTick();
          const unit = sample === idle ? "B/s" : "MiB/s";
          await page.waitFor(`document.querySelector("${path === "/" ? ".nc .rs" : ".d-net"} .rate-u").textContent === "${unit}"`);
          await wait(720);
        }
        assert.deepEqual(await page.eval("return window.liveShift"),[],`${path} at ${width}px`);
        await checkWidth();
      } finally {
        await page.eval("cancelAnimationFrame(window.liveFrame)");
      }
    };
    await check("/",".nc",1440,[".strip-tr",".nc .m-t .v",".nc .tr",".nc .pings",".nc .f6-foot"]);
    for (const width of [900,320]) {
      await check("/node/de-01",".chart-cv canvas",width,[
        ".d-net .up",".d-net .dn",".d-tr",".net-pane",".connections",".connections.i3",
        ".net-pane .kv .io.up",".net-pane .kv .io.dn",".t10-zone",".charts"
      ]);
    }
  });

  test("live ping rows keep their lanes across slow samples, timeouts and disconnects", async () => {
    const sample = (rtt, online = true) => ({
      online, pings: [1,2,3].map(target_id => ({ target_id, ok: rtt !== null, rtt_ms: rtt ?? 0 }))
    });
    for (const [path, width, box, signal] of [
      ["/", 390, ".nc .strip-p", ".nc .pings .v"],
      ["/admin/settings", 1280, ".p9-delay", ".p9-delay"],
      ["/admin/settings", 390, ".p9-delay", ".p9-delay"],
      ["/admin/settings", 320, ".p9-delay", ".p9-delay"]
    ]) {
      hub.reset();
      hub.showOnly(["de-01"]);
      hub.setNode("de-01",sample(8));
      await open(path,signal,width);
      const bounds = () => page.eval(`return [${el(box)},document.querySelector(".p9-addr")].filter(Boolean).map(e => {
        const { x,y,width,height } = e.getBoundingClientRect();
        return [x,y,width,height];
      });`);
      const initial = await bounds();
      for (const values of [sample(12345),sample(null),sample(null,false),sample(8)]) {
        const prior = await text(signal);
        hub.setNode("de-01",values);
        hub.pushTick();
        if (values.pings[0].ok) {
          await page.waitFor(`${el(signal)}.textContent.includes("${values.pings[0].rtt_ms}")`);
        } else if (prior !== "—") {
          await page.waitFor(`${el(signal)}.textContent.trim() !== ${JSON.stringify(prior)}`);
        }
        await wait(40);
        assert.deepEqual(await bounds(),initial,`${path} at ${width}px`);
      }
    }
  });

  test("availability refreshes, errors and retries leave the strip and following panels in place", async () => {
    const clean = { utc_offset: 8, buckets: Array.from({ length: 30 }, (_, i) => ({
      start: i * 86400, stop: (i + 1) * 86400, up: 86400, down: 0, incidents: 0
    })) };
    const refresh = () => page.eval('document.dispatchEvent(new Event("visibilitychange"))');
    for (const admin of [false,true]) for (const width of [1280,320]) {
      hub.reset();
      await open(admin ? "/admin/nodes/de-01/alerts" : "/node/de-01", ".hb-strip i.partial", width);
      const next = admin ? ".r7-journal" : ".net-pane";
      await find(next);
      const layout = () => page.eval(`
        await document.fonts.ready;
        const rect = node => {
          const b = node.getBoundingClientRect();
          return [b.x,b.y+scrollY,b.width,b.height];
        };
        const strip = ${el(".hb-strip")};
        return [rect(${el(next)}), strip && rect(strip)];`);
      const before = await layout();
      hub.setAvailability(clean);
      await refresh();
      await expectCount(".hb-strip i.ok:not(.hatched)",30);
      assert.deepEqual(await layout(),before);
      if (!admin) await click(".hb-readout");
      const opened = await layout();
      hub.setAvailability({},502);
      await refresh();
      const retry = admin ? ".hb-admin .hb-pending button" : "#history-records button";
      await find(retry);
      assert.deepEqual((await layout())[0],opened[0]);
      hub.setAvailability(undefined);
      await click(retry);
      await find(".hb-strip i.partial");
      assert.deepEqual(await layout(),opened);
      await checkWidth();
    }
  });

  test("a window without connection counters falls back to throughput", async () => {
    hub.reset();
    await open("/node/de-01",".chart-toggle");
    await click(".chart-toggle");
    await page.waitFor("document.querySelector('.chart:nth-child(3) .lg')?.textContent.includes('TCP')");
    await page.eval(`
      const realFetch = window.fetch.bind(window);
      window.fetch = async (url, init) => {
        const res = await realFetch(url, init);
        if (!url.includes("range=m1y")) return res;
        const data = await res.json();
        for (const point of data.metrics) delete point.conns;
        window.olderHistory = true;
        return Response.json(data);
      };
    `);
    await click(".charts-h .seg button:last-of-type");
    await page.waitFor("window.olderHistory && !document.querySelector('.chart:nth-child(3) .lg')?.textContent.includes('TCP')");
    assert.ok(await text(".chart:nth-child(3) .lg"));
    assert.equal(await text(".chart-toggle"), undefined);
    await click(".charts-h .seg button:nth-of-type(2)");
    await page.waitFor("document.querySelector('.chart:nth-child(3) .lg')?.textContent.includes('TCP')");
  });

  test("connections share the network chart, UTC cursor and fixed panel height", async () => {
    hub.reset();
    await open("/node/de-01",".chart-toggle");
    await find(".t10-plot");
    const layout = () => page.eval("return [...document.querySelectorAll('.chart')].map(el => el.offsetHeight)");
    const initial = await layout();
    await click(".chart-toggle");
    await page.waitFor("document.querySelector('.chart:nth-child(3) .lg')?.textContent.includes('TCP')");
    assert.deepEqual(await layout(),initial);
    for (const width of [1440,390,320]) {
      await page.setViewport(width,900,1);
      const pointer = async (s,ratio) => {
        const pt = await page.eval(`const node=${el(s)}; node.scrollIntoView({block:'center'});
          const box=node.getBoundingClientRect();return [box.left+box.width*${ratio},box.top+box.height/2]`);
        await page.mouseMove(...pt);
      };
      const before = await layout();
      await pointer(".chart:nth-child(3) canvas",.54);
      await find(".t10-marker");
      await expectCount(".chart-ro",3);
      assert.match(await text(".chart:nth-child(3) .chart-ro"),/TCP.*UDP/);
      assert.deepEqual(await layout(),before);
      await page.mouseMove(1,1);
      await pointer(".t10-plot",.52);
      await expectCount(".chart-ro",3);
      assert.match(await text(".chart:nth-child(3) .chart-ro"),/TCP.*UDP/);
      assert.deepEqual(await layout(),before);
      await checkWidth();
      await page.mouseMove(1,1);
    }
    await click(".chart-toggle");
    await page.waitFor("document.querySelector('.chart-toggle').textContent.includes('/s')");
  });

  test("hovered chart readouts fit and leave each plot in place", async () => {
    hub.reset();
    await open("/node/de-01",".chart-cv canvas");
    for (const width of [1440,390,320]) {
      await page.setViewport(width,900,1);
      const layout = () => page.eval(`return Array.from(document.querySelectorAll(".chart-cv canvas"),el=>{
        const r=el.getBoundingClientRect();
        return [r.left,r.top+scrollY,r.width,r.height];
      })`);
      for (let i = 1; i <= 3; i++) {
        const selector = `.chart:nth-child(${i}) .chart-cv canvas`;
        await page.mouseMove(1,1);
        const point = await page.eval(`const el=${el(selector)};el.scrollIntoView({block:"center"});
          const b=el.getBoundingClientRect();return [b.x+b.width*.55,b.y+b.height/2]`);
        const initial = await layout();
        await page.mouseMove(...point);
        await expectCount(".chart-ro",3);
        assert.deepEqual(await layout(),initial);
        const clipped = await page.eval(`return [...document.querySelectorAll(".chart-ro, .chart-values")].some(
          el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)`);
        assert.equal(clipped,false,`readouts truncated at ${width}px`);
        await page.mouseMove(1,1);
        await expectCount(".chart-ro",0);
        assert.deepEqual(await layout(),initial);
      }
    }
  });

  test("scrubbing latency keeps the network pane and both plots still", async () => {
    hub.reset();
    await open("/node/de-01",".t10-plot");
    const layout = () => page.eval(`
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return [".net-pane", ".net-pane .d-tr", ".t10-plot", ".charts"].map(selector => {
        const { top, height } = document.querySelector(selector).getBoundingClientRect();
        return [top + scrollY, height];
      });
    `);
    for (const width of [1440, 900, 390, 320]) {
      await page.mouseMove(1,1);
      await page.setViewport(width,920,1);
      const plot = await page.eval(`
        const el = document.querySelector(".t10-plot");
        el.scrollIntoView({ block: "center" });
        const { x, y, width, height } = el.getBoundingClientRect();
        return { x, y: y + height / 2, step: width / (Number(el.getAttribute("aria-valuemax")) - 1) };
      `);
      const initial = await layout();
      assert.ok(await text(".t10-loss-note"));
      const moveTo = i => page.mouseMove(plot.x + plot.step * i,plot.y);
      await moveTo(70);
      await find(".t10-stamp");
      assert.equal(await text(".t10-loss-note"), "");
      assert.deepEqual(await layout(),initial,`normal sample at ${width}px`);
      await moveTo(2);
      await find(".t10-ms.bad");
      assert.ok(await text(".t10-loss-note"));
      assert.deepEqual(await layout(),initial,`timeout at ${width}px`);
      await moveTo(4);
      assert.equal(await text(".lane1 .t10-ms"),"—");
      assert.deepEqual(await layout(),initial,`missing sample at ${width}px`);
      await page.clickAt(plot.x + plot.step * 2,plot.y);
      await find(".t10-return");
      assert.deepEqual(await layout(),initial,`pinned point at ${width}px`);
      await page.mouseMove(1,1);
      await click(".t10-return");
      await expectCount(".t10-stamp",0);
      assert.deepEqual(await layout(),initial,`reset at ${width}px`);
      await moveTo(70);
      await find(".t10-stamp");
      await page.mouseMove(1,1);
      await expectCount(".t10-stamp",0);
      assert.deepEqual(await layout(),initial,`leave at ${width}px`);
    }
    await click(".t10-legend-key.lane0");
    await expectCount(".t10-stroke",1);
    await expectCount(".t10-loss-note",0);
  });

  test("a sustained slowdown leaves both bands readable as the window rolls", async () => {
    for (const slow of [36,37]) {
      hub.reset();
      const series = [1,2,3].map(carrier => ({
        carrier, points: Array.from({length:60}, (_,i) => [i,2,2,
          carrier === 1 ? (i >= 60-slow ? 610 : 160) : carrier === 2 ? 210 : 190])
      }));
      hub.setLatency({start:Date.UTC(2026,11,21,15)/1000 + slow*60,step:60,count:60,series});
      await open("/node/de-01",".t10-upper",390);
      await expectCount(".t10-level",5);
      const before = await text(".t10-legend");
      await click(".t10-scale");
      await expectCount(".t10-level",6);
      assert.equal(await text(".t10-legend"),before);
      await click(".t10-scale");
      await expectCount(".t10-level",5);
    }
  });

  test("enlarged latency shares the existing chart, pinned values, period and focus", async () => {
    hub.reset();
    await open("/node/de-01",".t10-zoom",1280);
    const dimensions = () => page.eval(`return [".net-pane",".t10-zone",".t10-plot"].map(q=>document.querySelector(q).offsetHeight)`);
    const escape = async () => {
      for (const type of ["keyDown","keyUp"]) await page.send("Input.dispatchKeyEvent",
        { type, key:"Escape", code:"Escape", windowsVirtualKeyCode:27 });
    };
    for (const [width,height] of [[1280,880],[390,844],[320,660],[846,390]]) {
      await page.setViewport(width,height,1);
      await page.eval("document.querySelector('.t10-plot').focus()");
      await page.send("Input.dispatchKeyEvent",{ type:"keyDown",key:"End",code:"End",windowsVirtualKeyCode:35 });
      await find(".t10-stamp");
      const before = await dimensions(), pinned = await text(".t10-stamp");
      await click(".t10-zoom");
      await find(".t10-large[open] .t10-plot");
      await expectCount(".t10-plot",1);
      await expectCount(".t10-large .t10-stroke",3);
      await find(".t10-large .t10-stamp");
      assert.equal(await text(".t10-stamp"),pinned);
      const after = await dimensions();
      assert.deepEqual(after.slice(0,2),before.slice(0,2));
      assert.ok(after[2]>before[2]);
      assert.ok(await page.eval(`const el=document.querySelector('dialog');
        return el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().bottom<=innerHeight+1;`));
      await click(".t10-large .t10-time .seg button:first-of-type");
      await find(".t10-ticks.span-1h");
      await click(".t10-large .t10-legend-key.lane1");
      await expectCount(".t10-stroke",1);
      await escape();
      await expectCount(".t10-large",0);
      await find(".t10-zone .t10-zoom:focus");
      await find(".t10-ticks.span-1h");
      await expectCount(".t10-stroke",1);
      await click(".t10-legend-key.lane1");
      await expectCount(".t10-stroke",3);
      assert.deepEqual(await dimensions(),before);
      await checkWidth();
    }
  });

  test("isolated latency peaks retain their readings and can return to a linear scale without reflow", async () => {
    hub.reset();
    const series = [1,2,3].map(carrier => ({
      carrier, points: Array.from({length:60}, (_,i) => {
        if (carrier === 1 && i === 20) return [i,2,2,695];
        if (carrier === 3 && i === 59) return [i,2,1,1231];
        return [i,2,2,[152,210,200][carrier-1] + i%14];
      })
    }));
    hub.setLatency({start: Date.UTC(2026,11,21,15) / 1000, step:60, count:60, series});
    await open("/node/de-01",".t10-plot",1280);
    await expectCount(".t10-level",5);
    const layout = () => page.eval(`return [".net-pane",".t10-zone",".t10-plot",".t10-scale",".t10-time"].map(q=>{
      const el=document.querySelector(q); return [el.offsetLeft, el.offsetHeight, el.offsetWidth];
    })`);
    for (const width of [1280,390,320]) {
      await page.setViewport(width,820,1);
      await checkWidth();
      const baseline = await layout();
      const average = await text(".t10-legend");
      const overflow = await page.eval("const h=document.querySelector('.t10-head');return h.scrollWidth-h.clientWidth");
      assert.ok(overflow <= 1, `${width}px header overflowed by ${overflow}px`);
      await page.eval("const p=document.querySelector('.t10-plot');p.focus();p.dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}));");
      await find(".t10-stamp");
      assert.match(await text(".t10-legend-key.lane2 .t10-ms"),/1231/);
      assert.match(await text(".t10-loss-note"),/50%/);
      assert.deepEqual(await layout(),baseline);
      await page.eval("document.querySelector('.t10-plot').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));");
      await click(".t10-scale");
      await expectCount(".t10-level",6);
      assert.equal(await text(".t10-legend"),average);
      assert.deepEqual(await layout(),baseline);
      await click(".t10-scale");
      await expectCount(".t10-level",5);
      assert.deepEqual(await layout(),baseline);
    }
    await select(".t10-choose",2); // 30m uses the extra period label.
    await find(".t10-choose.longer");
    assert.ok(await page.eval("const h=document.querySelector('.t10-head');return h.scrollWidth<=h.clientWidth+1"));
    await click(".t10-zoom");
    await find(".t10-large .t10-upper");
    await click(".t10-large .t10-scale");
    await expectCount(".t10-large .t10-upper",0);
    await click(".t10-large .t10-zoom");
    await find(".t10-choose.longer");
    await click(".t10-legend-key.lane1");
    await expectCount(".t10-stroke",1);
    await expectCount(".t10-level",7);
    assert.deepEqual(await page.eval("return [...document.querySelectorAll('.t10-level span')].map(el=>Number(el.textContent))"), [0,50,100,150,200,250,300]);
    await expectCount(".t10-scale",0);
  });

  test("loss bands are passive and inspectable by hovering or keyboard, including across midnight", async () => {
    hub.reset();
    const series = [
      { carrier: 1, points: [[0,2,2,40],[1,4,2,120],[2,2,2,60],[4,1,1,75]] },
      { carrier: 2, points: [[1,2,2,50],[2,2,0,null],[4,2,2,60]] },
      { carrier: 3, points: [[1,1,1,30],[2,3,3,50],[4,1,0,null]] }
    ];
    hub.setLatency({ start: Date.UTC(2026,11,21,15,40) / 1000, step:600, count:5, series });
    await open("/node/de-01",".t10-miss",320);
    const height = () => page.eval("return document.querySelector('.net-pane').getBoundingClientRect().height");
    const baseline = await height();
    await click(".t10-sample-button");
    await find(".t10-samples");
    assert.equal(await text(".t10-samples tbody tr:first-child td:nth-child(2)"), "7 / 9");
    assert.equal(await text(".t10-samples tbody tr:first-child td:last-child"), "80%");
    assert.equal(await height(),baseline);
    assert.equal(await page.eval("return document.documentElement.scrollWidth <= innerWidth"), true);
    await click(".t10-sample-button");
    await expectCount(".t10-miss",2);
    await expectCount(".t10-loss button,.t10-loss [role=button],.t10-loss a",0);
    assert.match(await text(".t10-loss"),lang==="zh" ? /2 段丢包/ : /2 loss periods/);
    const plot = await page.eval(`
      const el=document.querySelector(".t10-plot");
      el.scrollIntoView({block:"center"});
      const r=el.getBoundingClientRect();
      return {x:r.x,y:r.y+r.height/2,step:r.width/4};`);
    const hover = i => page.mouseMove(plot.x + plot.step*i - 1,plot.y);
    await hover(1);
    await find(".t10-miss.active");
    assert.equal(await text(".t10-stamp"),"12/21 23:50–12/22 00:00");
    assert.equal(await text(".t10-legend-key.lane0 .t10-ms"),"120.0 ms");
    assert.match(await text(".t10-loss-note .lane0"),/50%/);
    assert.equal(await text(".t10-loss-note .lane1"),"");
    assert.equal(await height(),baseline);
    await hover(2);
    assert.equal(await text(".t10-stamp"),"12/22 00:00–00:10");
    assert.match(await text(".t10-loss-note .lane1"),/100%/);
    await hover(4);
    assert.equal(await text(".t10-stamp"),"12/22 00:20–00:30");
    assert.match(await text(".t10-loss-note .lane2"),/100%/);
    assert.equal(await height(),baseline);
    await page.mouseMove(1,1);
    await expectCount(".t10-stamp",0);
    await click(".t10-legend-key.lane1");
    await expectCount(".t10-miss",1);
    await expectCount(".t10-loss button",0);
    await click(".t10-plot");
    await find(".t10-stamp.loss");
    assert.equal(await text(".t10-stamp"),"12/22 00:00–00:10");
    assert.match(await text(".t10-loss-note"),/100%/);
    assert.equal(await height(),baseline);
    const key = key => page.eval(`document.querySelector(".t10-plot").dispatchEvent(new KeyboardEvent("keydown",{key:${JSON.stringify(key)},bubbles:true}));`);
    await key("ArrowLeft");
    assert.match(await text(".t10-stamp"),/23:50/);
    await key("Escape");
    await expectCount(".t10-stamp",0);
    await checkWidth();
  });

  test("ordinary chart pins retain the chosen interval and counts across updates", async () => {
    hub.reset();
    const start = Date.UTC(2026,11,21,15,40) / 1000;
    const data = shift => ({ start:start+shift, step:60, count:3,
      series:[{carrier:1, points:[[0,2,1,55],[1,2,2,90],[2,2,2,88]]}] });
    hub.setLatency(data(0));
    await open("/node/de-01",".t10-plot");
    await click(".t10-plot");
    await find(".t10-stamp");
    const pinned = await text(".t10-stamp");
    hub.setLatency(data(60));
    hub.setAvailability({utc_offset:8,buckets:[{start,stop:start+60,up:60,down:0,incidents:0}]});
    await page.eval('document.dispatchEvent(new Event("visibilitychange"))');
    await expectCount(".hb-strip i",1);
    assert.equal(await text(".t10-stamp"), pinned);
    await click(".t10-return");
    await page.eval('const c=document.querySelector(".t10-plot"); c.focus(); c.dispatchEvent(new KeyboardEvent("keydown",{key:"Home",bubbles:true}))');
    await find(".t10-stamp");
    const keyboard = await text(".t10-stamp");
    hub.setLatency(data(120));
    hub.setAvailability({utc_offset:8,buckets:[]});
    await page.eval('document.dispatchEvent(new Event("visibilitychange"))');
    await expectCount(".hb-strip i",0);
    assert.equal(await text(".t10-stamp"), keyboard);
    await click(".t10-return");
    await expectCount(".t10-return",0);
  });

  test("pinned availability retains the original calendar period until released", async () => {
    hub.reset();
    const start = Date.UTC(2026,11,21,16) / 1000;
    const windowAt = t => ({utc_offset:8,buckets:[{start:t,stop:t+86400,up:86400,down:0,incidents:0}]});
    hub.setAvailability(windowAt(start));
    await open("/node/de-01",".hb-strip i");
    await click(".hb-strip");
    await find(".hb-balloon");
    const stamp = await text(".hb-balloon");
    hub.setAvailability(windowAt(start+86400));
    hub.setLatency({start,step:600,count:2,series:[{carrier:1,points:[[0,2,2,130]]}]});
    await page.eval('document.dispatchEvent(new Event("visibilitychange"))');
    await find('.t10-plot[aria-valuemax="2"]');
    assert.equal(await text(".hb-balloon"),stamp);
    await page.eval('document.querySelector(".hb-strip").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
    await expectCount(".hb-balloon",0);
    await click(".hb-strip");
    await find(".hb-balloon");
    assert.notEqual(await text(".hb-balloon"),stamp);
  });

  test("prices remain visible without coordinates", async () => {
    hub.reset();
    hub.showOnly(["de-01"]);
    hub.setNode("de-01",{region:"DE",region_name:"Germany",lat:null,lon:null,price:45,currency:"CNY",bill_cycle:"year"});
    await open("/",".nc",390);
    await find(".cost-only .a5-money");
    assert.match(await text(".cost-only .a5-money"), /45/);
    await checkWidth();
  });

  test("a selected packet loss interval stays readable while the window rolls forward", async () => {
    hub.reset();
    const start = Date.UTC(2026,11,21,15,40) / 1000;
    const sampleWindow = (time, good) => ({ start:time, count:144, step:600,
      series: [{ carrier:1, points:[[0,10,good,120],[1,10,10,80]] }] });
    hub.setLatency(sampleWindow(start,5));
    await open("/node/de-01",".t10-miss",390);
    await page.eval('const c=document.querySelector(".t10-plot"); c.focus(); c.dispatchEvent(new KeyboardEvent("keydown",{key:"Home",bubbles:true}))');
    await find(".t10-stamp.loss");
    const selected = await text(".t10-stamp");
    assert.match(await text(".t10-loss-note"),/50%/);
    hub.setLatency(sampleWindow(start+60,10));
    hub.setAvailability({ utc_offset:8, buckets:[{ start, stop:start+86400, up:86400, down:0, incidents:0 }] });
    await page.eval('document.dispatchEvent(new Event("visibilitychange"))');
    await expectCount(".hb-strip i",1);
    await page.eval('await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    assert.equal(await text(".t10-stamp"),selected);
    assert.match(await text(".t10-loss-note"),/50%/);
    await click(".t10-return");
    await expectCount(".t10-miss",0);
    assert.match(await text(".t10-loss"),/0%/);
  });

  test("all eleven time windows are independent of performance and availability, including touch", async () => {
    hub.reset();
    await open("/node/de-01",".t10-plot",390);
    const check = async (range,n) => {
      await find(".t10-ticks.span-"+range);
      assert.equal(await page.eval(`return document.querySelector(".t10-plot").getAttribute("aria-valuemax")`),String(n));
      await expectCount(".hb-strip i",30);
      assert.equal(await page.eval(`return document.querySelector(".detail .charts-h .seg button:nth-of-type(2)").getAttribute("aria-checked")`),"true");
      await checkWidth();
    };
    for (const [i,r,n] of [[1,"1h",60],[2,"6h",120],[3,"24h",144],[4,"7d",168]]) {
      await click(".t10-time .seg button:nth-of-type("+i+")");
      await check(r,n);
    }
    let index = 1;
    for (const [r,n] of [["10m",10],["30m",30],["12h",144],["2d",144],["4d",144],["30d",180],["1y",365]]) {
      await select(".t10-choose",index++);
      await check(r,n);
    }
    await page.send("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:1});
    try {
      const pos = await page.eval(`const p=document.querySelector(".t10-plot"); p.scrollIntoView({block:"center"});
        const b=p.getBoundingClientRect();return {x:b.x+b.width/3,y:b.y+b.height/2}`);
      await page.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[pos]});
      await page.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{...pos,x:pos.x+40}]});
      await page.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      await find(".t10-return");
      assert.ok(await text(".t10-stamp"));
    } finally { await page.send("Emulation.setTouchEmulationEnabled",{enabled:false}); }
    await click(".t10-return");
    await expectCount(".t10-return",0);
    assert.equal(await page.eval("return !!document.querySelector('.r7-journal,.hb-measures')"),false);
  });

  test("narrow layouts stay inside the viewport with all controls available", async () => {
    hub.reset();
    for (const [path,ready] of [["/node/de-01",".t10-plot"],["/admin/settings",".p9-line"],["/admin/alerts",".r7-sheet"]]) {
      await open(path,ready,320);
      if (path.endsWith("alerts")) await click(".r7-entry:has(#rule-network) .r7-disclose");
      const widths = path.endsWith("settings") ? [320,350,375,390,470,471,600,601,768,1024,1280] : [320,375,390,768,1024];
      for (const w of widths) {
        await page.setViewport(w,840,1);
        await wait(60);
        await checkWidth();
        const clipped = await page.eval(`
          return [...document.querySelectorAll(".g-k,.hb-title,.r7-pair,.charts-h,.data-settings .field,.t10-time")]
            .filter(n=>n.offsetWidth>0 && n.scrollWidth>n.clientWidth+3).map(n=>n.className);`);
        assert.deepEqual(clipped,[],path+" "+w);
        if (path.endsWith("settings")) {
          // A zero-width grid item evades the generic visible-overflow test.
          const fit = await page.eval(`
            const grid = document.querySelector(".data-settings");
            const size = grid.querySelector("output:not(.pick)");
            const button = grid.querySelector("button").getBoundingClientRect();
            const text = document.createRange();
            text.selectNodeContents(size);
            const value = text.getBoundingClientRect();
            return value.width > 0 && value.width <= size.clientWidth + 1 && size.scrollWidth <= size.clientWidth + 1 &&
              button.width > 0 && button.right <= grid.getBoundingClientRect().right + 1 &&
              (value.right + 4 <= button.left || value.bottom + 4 <= button.top);
          `);
          assert.ok(fit, "database size remains readable beside the backup action at " + w);
        }
      }
    }
    assert.deepEqual(page.errors,[]);
  });
});

test("public entry respects the build setting and the loopback admin form remains usable", async () => {
  hub.reset();
  hub.setAdmin(false);
  await page.goto(hub.url+"/login");
  await find('input[type="password"]');
  // A *.localhost name resolves to loopback but does not match the SSH-only host allowlist.
  const other = hub.url.replace("127.0.0.1","public.localhost");
  await page.goto(other+"/");
  await find(".nc");
  const login = () => page.eval(`return !!document.querySelector('a[href="/login"],input[type="password"]')`);
  if (process.env.VITE_ADMIN_LOOPBACK_ONLY === "1") assert.equal(await login(),false);
  if (!(await login())) {
    for (const route of ["/login","/admin/alerts","/admin/nodes/de-01/events"]) {
      await page.goto(other+route);
      await find(".nc");
      assert.equal(await login(),false);
      assert.equal(await page.eval("return !!document.querySelector('.r7-journal,.r7-sheet')"),false);
    }
  }
});
