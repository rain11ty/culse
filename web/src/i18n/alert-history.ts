import { defineMessages } from "./index";

export const alertHistory = defineMessages({
  title: "告警事件历史",
  retention: "保留最近 30 天，最多 500 条。按通知渠道分别记录。",
  refresh: "刷新", loading: "正在读取", empty: "暂无告警事件", unavailable: "无法读取历史，请稍后重试",
  previous: "上一页", next: "下一页", all: "全站", none: "未配置",
  time: "时间", node: "节点", event: "事件", channel: "渠道", result: "投递结果",
  state: {
    queued: "待投递", sent: "已发送", failed: "发送失败", rejected: "被拒绝",
    interrupted: "结果未知", unconfigured: "未发送", retrying: "待重试"
  },
  kind: {
    security: "账号安全", node_offline: "节点离线", node_recovered: "恢复上线", node_expiry: "临近到期",
    traffic_threshold: "周期流量预警", traffic_daily_limit: "当日流量超限",
    maintenance_end: "维护结束仍有异常",
    network_high: "网络质量异常", network_recovered: "网络质量恢复",
    resource_high: "资源超限", resource_recovered: "资源恢复", test: "测试通知",
    traffic_daily: "流量日报", traffic_weekly: "流量周报", traffic_monthly: "流量月报"
  },
  metric: { CPU: "CPU", RAM: "内存", Disk: "磁盘", Download: "下载", Upload: "上传", telecom: "电信", unicom: "联通", mobile: "移动" },
  duration: (s: number) => s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`
}, {
  title: "Alert history",
  retention: "Up to 500 entries from the last 30 days, one per channel.",
  refresh: "Refresh", loading: "Loading", empty: "No alert events yet", unavailable: "History unavailable. Try again.",
  previous: "Previous", next: "Next", all: "Site", none: "Not configured",
  time: "Time", node: "Node", event: "Event", channel: "Channel", result: "Delivery",
  state: {
    queued: "Queued", sent: "Sent", failed: "Failed", rejected: "Rejected",
    interrupted: "Unknown", unconfigured: "Not sent", retrying: "Retry scheduled"
  },
  kind: {
    security: "Account security", node_offline: "Node offline", node_recovered: "Back online", node_expiry: "Expiring soon",
    traffic_threshold: "Cycle usage alert", traffic_daily_limit: "Daily limit exceeded",
    maintenance_end: "Still affected after maintenance",
    network_high: "Network degraded", network_recovered: "Network recovered",
    resource_high: "High usage", resource_recovered: "Usage recovered", test: "Test message",
    traffic_daily: "Daily traffic", traffic_weekly: "Weekly traffic", traffic_monthly: "Monthly traffic"
  },
  metric: { CPU: "CPU", RAM: "RAM", Disk: "Disk", Download: "Download", Upload: "Upload", telecom: "Telecom", unicom: "Unicom", mobile: "Mobile" },
  duration: (s) => s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
});
