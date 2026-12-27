import { defineMessages } from "./index";

export const security = defineMessages({
  title: "两步验证", off: "未开启", on: "已开启", left: (n: number) => `还剩 ${n} 个恢复码`,
  begin: "设置验证器", enable: "确认启用", disable: "关闭两步验证", renew: "更换恢复码",
  cancel: "取消", close: "完成", retry: "重试", unavailable: "此 Hub 未编入 Mbed TLS，无法开启两步验证。",
  password: "当前密码", code: "验证器中的 6 位动态码", proof: "动态码或一次性恢复码",
  scan: "请在 5 分钟内用验证器扫码，或手动输入下方密钥。", qr: "验证器绑定二维码",
  save: "一次性恢复码只显示这一次。请离线保存，每个可代替一次动态码。", saved: "我已保存恢复码",
  renewHelp: "更换后旧恢复码立即失效。", disableHelp: "关闭后只需密码即可登录。", expired: "绑定已过期，请重新设置。",
  uncertain: "请求中断，操作可能已生效。请核对状态。如果没有收到新恢复码，请重新生成。",
  acknowledged: "已启用。下次验证请等验证器显示新动态码。",
  sessions: "将退出其他会话，并撤销待用的 Agent 注册码。", verify: "请输入下一组动态码，或使用未用过的恢复码。"
}, {
  title: "Two-factor authentication", off: "Off", on: "On", left: (n: number) => `${n} recovery codes left`,
  begin: "Set up authenticator", enable: "Enable", disable: "Disable 2FA", renew: "Replace codes",
  cancel: "Cancel", close: "Done", retry: "Retry", unavailable: "This Hub requires a build with Mbed TLS for 2FA.",
  password: "Current password", code: "6-digit authenticator code", proof: "Authentication or recovery code",
  scan: "Scan with your authenticator or enter the key below within 5 minutes.", qr: "Authenticator QR code",
  save: "Keep these codes offline. They appear only once. Each replaces one authentication code.", saved: "I saved the codes",
  renewHelp: "Previous recovery codes will stop working.", disableHelp: "Only a password will be required.", expired: "Setup expired. Start again.",
  uncertain: "The request was interrupted. Check the current state. If new codes were not received, replace them again.",
  acknowledged: "Enabled. Wait for a fresh code before your next verification.",
  sessions: "Other sessions will close and unused Agent registration codes will be revoked.", verify: "Use the next code from your app or an unused recovery code."
});
