/**
 * 设置页「邮箱通知」的表单模型与纯函数。
 *
 * 真正的发信/SMTP/IMAP 逻辑在核心 `src/mail/index.ts`；work-app 只在
 * `~/.mocode/config` 里维护同一组 MOCODE_MAIL_* / MOCODE_SMTP_* / MOCODE_IMAP_* 键，
 * 让 host 与定时任务邮件子进程按同一份配置工作。
 *
 * 纯数据/纯函数，便于单测（不碰 fs/网络）。
 */

export interface MailSettingsView {
  user: string;
  pass: string;
  to: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  enabled: boolean;
}

export interface MailProviderPreset {
  match: RegExp;
  smtp: string;
  imap: string;
}

/** 与核心 src/mail/providers.ts 保持同一张域名表（work-app 不能跨包 import 核心源码）。 */
export const MAIL_PROVIDER_PRESETS: MailProviderPreset[] = [
  { match: /@gmail\.com$/i, smtp: 'smtp.gmail.com', imap: 'imap.gmail.com' },
  { match: /@(qq|foxmail)\.com$/i, smtp: 'smtp.qq.com', imap: 'imap.qq.com' },
  { match: /@163\.com$/i, smtp: 'smtp.163.com', imap: 'imap.163.com' },
  { match: /@126\.com$/i, smtp: 'smtp.126.com', imap: 'imap.126.com' },
  { match: /@(outlook|hotmail|live)\.com$/i, smtp: 'smtp.office365.com', imap: 'outlook.office365.com' },
  { match: /@(?:.*\.)?sina\.com$/i, smtp: 'smtp.sina.com', imap: 'imap.sina.com' },
];

export function guessMailHosts(user: string): { smtp: string; imap: string } | undefined {
  const hit = MAIL_PROVIDER_PRESETS.find((item) => item.match.test(user.trim()));
  return hit ? { smtp: hit.smtp, imap: hit.imap } : undefined;
}

function positivePort(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback;
}

export function defaultMailSettings(): MailSettingsView {
  return { user: '', pass: '', to: '', smtpHost: '', smtpPort: 465, smtpSecure: true, imapHost: '', imapPort: 993, imapSecure: true, enabled: true };
}

export function isMailSettingsConfigured(view: Pick<MailSettingsView, 'user' | 'pass' | 'smtpHost' | 'imapHost'>): boolean {
  return !!view.user.trim() && !!view.pass.trim() && !!view.smtpHost.trim() && !!view.imapHost.trim();
}

/** 从 ~/.mocode/config 快照解析表单；缺省字段给默认值（收件人默认 = 发件账号）。 */
export function parseMailSettings(config: Record<string, string>): MailSettingsView {
  const user = (config.MOCODE_MAIL_USER ?? '').trim();
  const defaults = defaultMailSettings();
  return {
    user,
    pass: config.MOCODE_MAIL_PASS ?? '',
    to: (config.MOCODE_MAIL_TO ?? user).trim(),
    smtpHost: (config.MOCODE_SMTP_HOST ?? '').trim(),
    smtpPort: positivePort(config.MOCODE_SMTP_PORT, defaults.smtpPort),
    smtpSecure: config.MOCODE_SMTP_SECURE !== 'false',
    imapHost: (config.MOCODE_IMAP_HOST ?? '').trim(),
    imapPort: positivePort(config.MOCODE_IMAP_PORT, defaults.imapPort),
    imapSecure: config.MOCODE_IMAP_SECURE !== 'false',
    enabled: config.MOCODE_MAIL_ENABLED !== 'false',
  };
}

/** 表单 → 写进 ~/.mocode/config 的键值补丁；null 表示删除该键。 */
export function mailSettingsPatch(input: Partial<MailSettingsView>, current?: MailSettingsView): Record<string, string | null> {
  const base = current ?? defaultMailSettings();
  const merged: MailSettingsView = {
    user: (input.user ?? base.user).trim(),
    pass: input.pass ?? base.pass,
    to: (input.to ?? base.to ?? '').trim(),
    smtpHost: (input.smtpHost ?? base.smtpHost).trim(),
    smtpPort: positivePort(input.smtpPort ?? base.smtpPort, base.smtpPort),
    smtpSecure: input.smtpSecure ?? base.smtpSecure,
    imapHost: (input.imapHost ?? base.imapHost).trim(),
    imapPort: positivePort(input.imapPort ?? base.imapPort, base.imapPort),
    imapSecure: input.imapSecure ?? base.imapSecure,
    enabled: input.enabled ?? base.enabled,
  };
  return {
    MOCODE_MAIL_USER: merged.user || null,
    MOCODE_MAIL_PASS: merged.pass || null,
    MOCODE_MAIL_TO: merged.to || null,
    MOCODE_SMTP_HOST: merged.smtpHost || null,
    MOCODE_SMTP_PORT: String(merged.smtpPort),
    MOCODE_SMTP_SECURE: String(merged.smtpSecure),
    MOCODE_IMAP_HOST: merged.imapHost || null,
    MOCODE_IMAP_PORT: String(merged.imapPort),
    MOCODE_IMAP_SECURE: String(merged.imapSecure),
    MOCODE_MAIL_ENABLED: merged.enabled ? null : 'false',
  };
}
