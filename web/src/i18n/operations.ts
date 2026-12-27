import { defineMessages } from "./index";

export const opsText = defineMessages({
  inventory: (nodes:number, targets:number, version:string) => `${nodes} 台节点 · ${targets} 个目标 · Hub ${version}`,
  disclosure: "保存后访客将能看到该节点的配置、运行情况、流量、价格、到期日和公开备注。可在下方核对访客视角。",
  publishLabels: "保存后访客将看到分组和标签。",
  title: "维护与接入", quiet: "维护静默", end: "结束静默", custom: "自定义", until: "静默至",
  local: "按浏览器本地时间，最长 7 天", start: "开始静默", half: "30 分钟", two: "2 小时",
  hint: "继续采样和记录。暂停离线、资源与三网故障和恢复通知，结束时只汇总仍存在的异常。流量、续费和报表照常发送。",
  archive: "归档节点", archived: "已归档", confirmArchive: "确认归档", restore: "恢复节点", confirmRestore: "确认恢复",
  archiveHint: "保留账本和历史，撤销接入并移出看板、费用与后续通知。",
  restoreHint: "恢复后保持隐藏和停用。重新签发凭据后再接入。", backup: "下载前会校验数据库副本。管理员密码、验证器和通知密钥需单独保管。",
  pause: "停用 Agent", confirm: "确认停用", paused: "Agent 已停用", pending: "等待首次上报",
  revoke: "立即断开并撤销原凭据，保留账本与历史。重新接入需要新凭据。",
  again: "通过一键安装或重新签发凭据恢复上报。", saveFirst: "请先保存或撤销编辑中的更改。",
  preview: "访客视角", hidden: "节点已隐藏，访客看不到这台机器。", invalid: "请先检查当前填写的内容。",
  empty: "暂无公开备注", loading: "正在生成预览…", failed: "预览不可用", note: "公开备注", labels: "公开分组和标签",
  details: "地区和配置", current: "未保存的预览 · 仅采用访客可见字段"
}, {
  inventory: (nodes:number, targets:number, version:string) => `${nodes} nodes · ${targets} targets · Hub ${version}`,
  disclosure: "Saving publishes this node’s specs, health, traffic, price, expiry and public notes. Check the guest preview below.",
  publishLabels: "Saving publishes this node’s group and tags.",
  title: "Maintenance and access", quiet: "Maintenance", end: "End maintenance", custom: "Custom", until: "Muted until",
  local: "Browser local time, up to 7 days", start: "Mute alerts", half: "30 min", two: "2 hours",
  hint: "Recording continues. Offline, resource and network notifications pause. Still-open issues are summarized at the end. Traffic, renewals and reports continue.",
  archive: "Archive node", archived: "Archived", confirmArchive: "Confirm archive", restore: "Restore node", confirmRestore: "Confirm restore",
  archiveHint: "Retain the ledger and history, revoke access and remove from the board, costs and future alerts.",
  restoreHint: "Restored nodes stay hidden and disabled. Issue fresh credentials to reconnect.", backup: "The database copy is verified before download. Back up credentials, 2FA and channel secrets separately.",
  pause: "Disable Agent", confirm: "Confirm disable", paused: "Agent disabled", pending: "Awaiting first report",
  revoke: "Disconnect and revoke credentials now. History and usage stay intact. A new credential is required to reconnect.",
  again: "Use one-step installation or reissue credentials to reconnect.", saveFirst: "Save or discard your changes first.",
  preview: "Guest preview", hidden: "Hidden node. Guests will not see this server.", invalid: "Check the draft fields first.",
  empty: "No public note", loading: "Preparing preview…", failed: "Preview unavailable", note: "Public note", labels: "Public group and tags",
  details: "Region and hardware", current: "Draft preview · Only publicly visible fields"
});

export const releaseText = defineMessages({
  title:"Agent 版本", target:"本次构建", review:"待核对", current:"相同", unseen:"未上报版本", hint:"仅比较已上报的版本。版本不同不一定需要升级，请先核对版本与架构，避免降级。",
  manual:"手动更新", note:"只适用于由此安装器管理、正在运行且 Hub 地址一致的 Agent。在目标机执行一次，确认版本和上报正常后再更新下一台。保留令牌与服务设置。",
  missing:"当前面板未内嵌安装包。", host:"可信 Hub 公网地址", show:"查看命令",
  supported:"支持", match:"核对版本和架构后再执行。服务启动失败将尝试恢复旧程序，连接需另行确认。",
  private:"隐藏地址", reveal:"显示地址", limited:"缺少网卡或 ICMP 扩展", last:"最后上报",
}, {
  title:"Agent versions", target:"Current build", review:"Review", current:"Matches", unseen:"Version unavailable", hint:"These are reported versions. A mismatch may be a newer build. Check architecture and version before upgrading.",
  manual:"Manual update", note:"Only for running Agents installed by this installer with the same Hub address. Update one host at a time, then check the version and reports. Credentials and service settings are retained.",
  missing:"No installer bundled with this Hub.", host:"Trusted public Hub address", show:"Show command",
  supported:"Supports", match:"Check the version and architecture. Startup failure triggers a rollback attempt. Verify reconnection separately.",
  private:"Hide addresses", reveal:"Show addresses", limited:"NIC or ICMP extension missing", last:"Last report",
});

export const renewalText = defineMessages({
  title:"30 天待续", help:"含今天，按北京时间和当前标价估算。仅供计划，未自动扣款。",
  unpriced:"未标价", rate:"缺少汇率", incomplete:(count:number) => `${count} 笔待补全`
}, {
  title:"Renewals · 30 days", help:"Includes today (UTC+8). Estimates use listed prices. No payments are made.",
  unpriced:"Unpriced", rate:"Rate unavailable", incomplete:(count) => `${count} incomplete`
});
