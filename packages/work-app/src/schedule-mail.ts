/**
 * 定时任务结果邮件：work-app 侧只负责「把结果交给核心层的邮件通道」。
 *
 * 为什么不在这里实现 SMTP：邮件配置（~/.mocode/config 的 MOCODE_MAIL_* / SMTP / IMAP）
 * 与发送实现都在 mocode 核心（src/mail/index.ts）。Electron 包不能跨包 import 核心源码，
 * 因此这里 spawn 已发布的 mocode 入口，用一个内部模式让核心自己发信 —— 配置、正文模板、
 * 失败语义全部只有一份。
 *
 * 任何一步失败（入口不存在、spawn 失败、SMTP 报错）都只返回状态，绝不影响任务结果。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveMocodeHostLaunchSpec } from '@mocode/runtime/host';

export type ScheduleMailStatus = 'sent' | 'skipped' | 'failed';

export interface ScheduleMailPayload {
  subject: string;
  text: string;
  html?: string;
}

/** 由 host 入口推出候选 mocode 入口（同一个 bin 目录），存在才用。纯函数便于单测。 */
export function mocodeEntryFrom(hostPath: string, exists: (file: string) => boolean): string | null {
  const candidate = path.join(path.dirname(hostPath), 'mocode.js');
  return exists(candidate) ? candidate : null;
}

function resolveMocodeEntry(): string | null {
  try {
    return mocodeEntryFrom(resolveMocodeHostLaunchSpec().hostPath, existsSync);
  } catch {
    return null;
  }
}

const SEND_TIMEOUT_MS = 30_000;

/** 发一封结果邮件。返回派发结果，不抛错。 */
export function sendScheduleMail(payload: ScheduleMailPayload): Promise<ScheduleMailStatus> {
  const entry = resolveMocodeEntry();
  if (!entry) return Promise.resolve('skipped');
  let dir: string;
  try {
    dir = mkdtempSync(path.join(os.tmpdir(), 'mocode-schedule-mail-'));
  } catch {
    return Promise.resolve('failed');
  }
  const file = path.join(dir, 'payload.json');
  try {
    writeFileSync(file, JSON.stringify(payload), 'utf8');
  } catch {
    rmSync(dir, { recursive: true, force: true });
    return Promise.resolve('failed');
  }
  return new Promise<ScheduleMailStatus>((resolve) => {
    execFile(
      process.execPath,
      [entry, '--notify-schedule-result', file],
      { timeout: SEND_TIMEOUT_MS, windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
      (error) => {
        rmSync(dir, { recursive: true, force: true });
        // 找不到 model/mail 配置时核心退出码非 0：对用户而言是「没发」，不是「发失败」。
        if (!error) return resolve('sent');
        resolve(error.code === 1 ? 'failed' : 'failed');
      },
    );
  });
}

export interface MailTestOutcome {
  ok: boolean;
  smtp: 'ok' | 'fail';
  imap: 'ok' | 'fail' | 'skipped';
  error?: string;
}

/** 设置页「发送测试邮件」：spawn 核心入口跑 SMTP+IMAP 自检，结果写回临时文件。 */
export function testConfiguredMail(): Promise<MailTestOutcome> {
  const entry = resolveMocodeEntry();
  if (!entry) return Promise.resolve({ ok: false, smtp: 'fail', imap: 'skipped', error: 'mocode entry not found' });
  let dir: string;
  try {
    dir = mkdtempSync(path.join(os.tmpdir(), 'mocode-mail-test-'));
  } catch {
    return Promise.resolve({ ok: false, smtp: 'fail', imap: 'skipped', error: 'temp dir failed' });
  }
  const out = path.join(dir, 'result.json');
  return new Promise<MailTestOutcome>((resolve) => {
    execFile(
      process.execPath,
      [entry, '--mail-test', out],
      { timeout: SEND_TIMEOUT_MS, windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
      () => {
        let parsed: MailTestOutcome | null = null;
        try { parsed = JSON.parse(readFileSync(out, 'utf8')) as MailTestOutcome; } catch { /* 没写出结果就按失败 */ }
        rmSync(dir, { recursive: true, force: true });
        resolve(parsed ?? { ok: false, smtp: 'fail', imap: 'skipped', error: 'test failed' });
      },
    );
  });
}
