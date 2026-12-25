// 启动阶段不能加载 config/index.ts，避免内部命令触发模型配置校验。
export function getHostWorkerId(): string | undefined {
  return process.env.MOCODE_WORKER_ID;
}

export function applyMailEnvDefaults(saved: Record<string, string>): void {
  for (const [key, value] of Object.entries(saved)) {
    if (key.startsWith('MOCODE_MAIL_') || key.startsWith('MOCODE_SMTP_') || key.startsWith('MOCODE_IMAP_')) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
}
