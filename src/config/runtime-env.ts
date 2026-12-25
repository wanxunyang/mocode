// 按调用时的环境读取，避免启动阶段提前加载配置单例。
export const autoGcEnabled = () => process.env.MOCODE_AUTO_GC !== 'false';
export const keepScratch = () => process.env.MOCODE_SCRATCH_KEEP === 'true';
export const transientTtlOverride = () => Number(process.env.MOCODE_TRANSIENT_TTL_DAYS);
export const strictSandboxEnabled = () => process.env.MOCODE_SANDBOX === 'strict';
export const mcpFilterEnabled = () => process.env.MOCODE_MCP_TOOL_FILTER !== 'false';
export const settleRetriesOverride = () => Number(process.env.MOCODE_CU_SETTLE_RETRIES);

export function reviewGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_TRACE: '0',
  };
}
