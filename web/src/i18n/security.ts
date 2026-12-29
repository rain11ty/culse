import { defineMessages } from "./index";

export const security = defineMessages({
  low: "恢复码即将用完。丢失验证器后，登录和重置各需要一枚。请趁已登录时更换，离线保存新码。",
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
  low: "You’re running low on recovery codes. Without your authenticator, sign-in and reset each need a separate code. Replace the codes while signed in and save the new set offline.",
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

export const sessions = defineMessages({
  title:"登录与安全", verify:"确认管理员身份", now:"当前会话", verifyHelp:"确认后，5 分钟内执行敏感操作无需重复验证。",
  refreshFailed:"操作已完成，但未能更新会话列表。请点击刷新。",
  accept:"验证并继续", wrong:"验证失败，请检查密码和验证码。", limited:"尝试过多，请稍后重试。", unavailable:"暂时无法完成操作，请刷新后重试。",
  logout:"注销", endOthers:"注销其他会话", refresh:"刷新", seen:"最近访问", expires:"到期", started:"登录于", recent:"安全记录",
  notices:"通过已配置的通知渠道发送安全提醒", more:"查看更多", empty:"暂无记录",
  help:"提醒未识别浏览器登录、使用恢复码、修改凭据或关闭两步验证。清除 Cookie 或重启 Hub 后会重新识别。",
  privacy:"按浏览器当地时间显示最近 30 天的记录，最多 128 条。一分钟内的失败合并计数。设备名称仅供辨认。", loading:"读取中…",
  kinds:{ new_device:"未识别的浏览器登录",login:"登录成功",logout:"已退出",failed:"身份验证失败",verify:"已确认身份",
    recovery:"使用了恢复码",enable:"开启两步验证",renew:"更换恢复码",disable:"关闭两步验证",revoke:"注销其他会话",
    publish:"扩大节点公开范围",password:"修改管理员凭据",channel:"更新通知渠道",notices_on:"启用安全提醒",notices_off:"关闭安全提醒",backup:"请求数据库备份" }
}, {
  title:"Sessions & security", verify:"Confirm your identity", now:"This session", verifyHelp:"After confirmation, sensitive actions are allowed for five minutes.",
  refreshFailed:"Action completed. The session list could not be updated. Select Refresh to try again.",
  accept:"Verify and continue", wrong:"Check your password and verification code.", limited:"Too many attempts. Try again later.", unavailable:"Action unavailable. Refresh and try again.",
  logout:"Sign out", endOthers:"Sign out other sessions", refresh:"Refresh", seen:"Last request", expires:"Expires", started:"Signed in", recent:"Security activity",
  notices:"Send security alerts to configured channels", more:"Show more", empty:"No events",
  help:"Alerts on unrecognized browser sign-in, recovery code use, credential changes or disabling 2FA. Clearing cookies or restarting the Hub resets recognition.",
  privacy:"Up to 128 events from 30 days, shown in local browser time. Failed checks are grouped in one-minute windows. Device labels are approximate.", loading:"Loading…",
  kinds:{ new_device:"Unrecognized browser",login:"Signed in",logout:"Signed out",failed:"Verification failed",verify:"Identity verified",
    recovery:"Recovery code used",enable:"2FA enabled",renew:"Recovery codes replaced",disable:"2FA disabled",revoke:"Other session revoked",
    publish:"Node visibility expanded",password:"Credentials changed",channel:"Alert channels updated",notices_on:"Security alerts enabled",notices_off:"Security alerts disabled",backup:"Database backup requested" }
});
