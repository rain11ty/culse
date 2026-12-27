import { defineMessages } from "./index";

export const opsText = defineMessages({
  title: "维护与接入", quiet: "维护静默", end: "结束静默", custom: "自定义", until: "静默至",
  local: "按浏览器本地时间，最长 7 天", start: "开始静默", half: "30 分钟", two: "2 小时",
  hint: "继续采样和记录。暂停离线、资源与三网故障和恢复通知，结束时只汇总仍存在的异常。流量、续费和报表照常发送。",
  pause: "停用 Agent", confirm: "确认停用", paused: "Agent 已停用", pending: "等待首次上报",
  revoke: "立即断开并撤销原凭据，保留账本与历史。重新接入需要新凭据。",
  again: "通过一键安装或重新签发凭据恢复上报。", saveFirst: "请先保存或撤销编辑中的更改。",
  preview: "访客视角", hidden: "节点已隐藏，访客看不到这台机器。", invalid: "请先检查当前填写的内容。",
  empty: "暂无公开备注", loading: "正在生成预览…", failed: "预览不可用", note: "公开备注", labels: "公开分组和标签",
  details: "地区和配置", current: "未保存的预览 · 仅采用访客可见字段"
}, {
  title: "Maintenance and access", quiet: "Maintenance", end: "End maintenance", custom: "Custom", until: "Muted until",
  local: "Browser local time, up to 7 days", start: "Mute alerts", half: "30 min", two: "2 hours",
  hint: "Recording continues. Offline, resource and network notifications pause. Still-open issues are summarized at the end. Traffic, renewals and reports continue.",
  pause: "Disable Agent", confirm: "Confirm disable", paused: "Agent disabled", pending: "Awaiting first report",
  revoke: "Disconnect and revoke credentials now. History and usage stay intact. A new credential is required to reconnect.",
  again: "Use one-step installation or reissue credentials to reconnect.", saveFirst: "Save or discard your changes first.",
  preview: "Guest preview", hidden: "Hidden node. Guests will not see this server.", invalid: "Check the draft fields first.",
  empty: "No public note", loading: "Preparing preview…", failed: "Preview unavailable", note: "Public note", labels: "Public group and tags",
  details: "Region and hardware", current: "Draft preview · Only publicly visible fields"
});
