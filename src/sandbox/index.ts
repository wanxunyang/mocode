// 沙箱子系统 barrel。叶子:仅 node:path / node:fs,不反向依赖业务。
export { getSandboxRoot, setSandboxRoot, withSandboxRoot } from './root.js';
export { jailResolve, jailGlobPattern, isInsideRoot, isStrictSandbox } from './jail.js';
export { filterEnv, isCommandDenied } from './command.js';
export { SANDBOX_EXEMPT_TOOLS, SANDBOX_PATH_TOOLS, enforceSandbox } from './policy.js';
