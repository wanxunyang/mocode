import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Tool, ToolRisk } from '../tools/types.js';
import { promptIntervention, type InterventionResult } from '../ui/intervention.js';
import { promptWithMail } from '../mail/index.js';
import { config } from '../config/index.js';
import type { Config } from '../config/index.js';
import { readConfigFile, updateConfigKey } from '../config/file.js';
import { getSandboxRoot, isInsideRoot, jailResolve, SANDBOX_PATH_TOOLS } from '../sandbox/index.js';
import { t } from '../i18n/index.js';
import { lookupElementRefName } from '../runtime/uia-selector.js';

export type PermissionScope = 'once' | 'session' | 'project';

export interface PermissionGrant {
  tool: string;
  fingerprint: string;
  scope: PermissionScope;
  projectRoot?: string;
}

export interface PermissionCheckOptions {
  projectRoot?: string;
  /** 由控制面为当前轮指定，允许常规操作跳过确认。 */
  autoApprove?: boolean;
  /** Test seam; production uses the normal intervention panel. */
  prompt?: (request: Parameters<typeof promptIntervention>[0]) => Promise<InterventionResult>;
  /** Tests may keep project grants in memory instead of touching the user profile. */
  persistProjectGrant?: boolean;
}

const PERMISSIONS_PATH = path.join(os.homedir(), '.mocode', 'permissions.json');
const PERMISSIONS_VERSION = 3;
let permanentGrants: PermissionGrant[] = [];
let permanentToolAllows = new Set<string>();
let permanentLoaded = false;
const sessionGrants: PermissionGrant[] = [];

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, stable(item)]),
    );
  }
  return value;
}

function canonicalProjectRoot(root: string): string {
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// 敏感内容谓词住在叶子模块 computer-review.ts(flows/ 要复用,而本文件将反过来读 flow 文件,
// 放叶子里避免 import 环);这里 re-export 保持既有 API 与测试不变。
import { computerTargetNeedsReview, computerTextNeedsReview } from './computer-review.js';
export { computerTargetNeedsReview, computerTextNeedsReview };
import { reviewFlowRun } from './flow-review.js';

/** computer 调用是否命中「强制 once」审查:敏感文本(type/key/set_value)或敏感按钮(click_element)。 */
export function computerArgsNeedReview(args: Record<string, unknown>): boolean {
  if (
    (args.action === 'type' || args.action === 'key' || args.action === 'set_value') &&
    typeof args.text === 'string'
  ) {
    if (computerTextNeedsReview(args.text)) return true;
  }
  if (args.action === 'click_element' && typeof args.ref === 'string') {
    const el = lookupElementRefName(args.ref);
    // ref 无登记(未 inspect / 已过期):工具会以 ELEMENT_NOT_FOUND 拒绝执行,这里不额外弹窗。
    if (el && computerTargetNeedsReview(el.name)) return true;
  }
  return false;
}

/** A grant is bound to the actual command or logical resources, never merely a tool name. */
export function permissionFingerprint(tool: Tool, args: Record<string, unknown>): string {
  let subject: unknown;
  if (tool.name === 'run_command' && typeof args.command === 'string') {
    subject = { command: args.command.trim() };
  } else if (tool.name === 'computer') {
    // computer:坐标/文本每次不同,进指纹会让每次点击都弹窗(功能上等同不可用)。
    // 按动作粒度授权:允许一次 left_click = 本会话允许任意坐标的左键。
    subject = { computer: typeof args.action === 'string' ? args.action : 'unknown' };
  } else if (tool.name === 'run_flow') {
    // run_flow:授权绑定 flow 名 + 文件 hash(flow 被改过,旧授权立即失效);参数值不进指纹。
    const review = reviewFlowRun(args);
    subject = { run_flow: review.name, hash: review.hash ?? 'unloadable' };
  } else {
    let resources: string[] | undefined;
    try {
      resources = tool.capabilities?.resources?.(args).filter(Boolean).sort();
    } catch {
      resources = undefined;
    }
    // File mutations may be granted by their concrete resource. Coarse resources such as
    // "workspace" must retain arguments so task/process-like calls cannot become tool-wide.
    subject = resources?.length && typeof args.path === 'string' ? { resources } : stable(args);
  }
  return crypto.createHash('sha256').update(JSON.stringify(subject)).digest('hex');
}

function validGrant(value: unknown): value is PermissionGrant {
  if (!value || typeof value !== 'object') return false;
  const grant = value as PermissionGrant;
  return (
    typeof grant.tool === 'string' &&
    typeof grant.fingerprint === 'string' &&
    grant.fingerprint.length > 0 &&
    (grant.scope === 'project' || grant.scope === 'session' || grant.scope === 'once')
  );
}

function loadPermanent(): PermissionGrant[] {
  if (permanentLoaded) return permanentGrants;
  permanentLoaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(PERMISSIONS_PATH, 'utf8')) as {
      version?: unknown;
      grants?: unknown[];
      alwaysAllowTools?: unknown[];
    };
    permanentGrants = Array.isArray(parsed.grants)
      ? parsed.grants.filter(validGrant).filter((grant) => grant.scope === 'project')
      : [];
    // Only the explicit v3 field enables broad grants. The retired legacy allowForever
    // field remains ignored so upgrades cannot silently restore old authorization.
    permanentToolAllows =
      parsed.version === PERMISSIONS_VERSION && Array.isArray(parsed.alwaysAllowTools)
        ? new Set(parsed.alwaysAllowTools.filter((tool): tool is string => typeof tool === 'string' && tool.length > 0))
        : new Set();
  } catch {
    permanentGrants = [];
    permanentToolAllows = new Set();
  }
  return permanentGrants;
}

function savePermanent(): void {
  try {
    fs.mkdirSync(path.dirname(PERMISSIONS_PATH), { recursive: true });
    const data = {
      version: PERMISSIONS_VERSION,
      grants: permanentGrants,
      alwaysAllowTools: [...permanentToolAllows].sort(),
    };
    fs.writeFileSync(PERMISSIONS_PATH, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  } catch {
    // A failed persistence write must never turn into broader authorization.
  }
}

/**
 * 工具的风险等级。合并工具可用 `resolveRisk` 按子操作给出不同等级
 * (如 memory 的 search/list 只读无副作用,其余会改持久状态)。
 */
export function getToolRisk(tool: Tool, args?: Record<string, unknown>): ToolRisk {
  if (tool.resolveRisk && args) {
    try {
      return tool.resolveRisk(args);
    } catch {
      // 动态判定失败按最严处理:宁可多问一次,不可把写操作当只读放过。
      return 'confirm';
    }
  }
  return tool.risk ?? 'safe';
}

function summarizeArgs(args: Record<string, unknown>, toolName?: string): string {
  // run_flow:弹窗展示整条 flow 的步骤摘要与参数(secret 以 *** 显示),而不是只有一个 flow 名。
  if (toolName === 'run_flow') return reviewFlowRun(args).summary;
  const lines: string[] = [];
  if (typeof args.path === 'string') lines.push(t('permission.path', { value: args.path }));
  if (typeof args.command === 'string') lines.push(t('permission.command', { value: args.command }));
  if (typeof args.action === 'string') {
    // computer 工具:动作名 + 坐标/文本预览(文本截断防长串刷屏)。
    const parts: string[] = [args.action];
    if (Array.isArray(args.coordinate)) parts.push(`@(${args.coordinate.join(', ')})`);
    if (typeof args.ref === 'string') {
      // click_element/set_value:弹窗显示 ref 对应的元素名,而不是只给一个无意义的 e9。
      const el = lookupElementRefName(args.ref);
      parts.push(el ? `${args.ref} ${el.role} ${JSON.stringify(el.name.slice(0, 60))}` : args.ref);
    }
    if (typeof args.text === 'string' && args.text) {
      const preview = args.text.slice(0, 80);
      parts.push(`"${preview}${args.text.length > 80 ? '…' : ''}"`);
    }
    lines.push(t('permission.computerAction', { value: parts.join(' ') }));
  }
  if (typeof args.prompt === 'string') {
    const preview = args.prompt.slice(0, 100);
    lines.push(t('permission.task', { value: `${preview}${args.prompt.length > 100 ? '…' : ''}` }));
  }
  return lines.length ? lines.join('\n') : t('permission.noArgs');
}

function matches(grant: PermissionGrant, tool: string, fingerprint: string, projectRoot: string): boolean {
  return (
    grant.tool === tool &&
    grant.fingerprint === fingerprint &&
    (grant.scope !== 'project' || grant.projectRoot === projectRoot)
  );
}

/**
 * 目标目录在工作区之外时的授权主语。
 *
 * 为什么不能沿用 permissionFingerprint:`file:<path>` 是按**单个文件**记授权的,跨仓库改
 * 一整个目录的代码会变成每个文件弹一次。这里把粒度放成「工具 + 目标目录」:同一目录下的
 * 写入一次授权即可,换目录仍要再问一次。
 */
function outsideFingerprint(toolName: string, dir: string): string {
  // win32 路径大小写不敏感:同一目录的大小写差异不能绕过已授予的授权。
  const subject = JSON.stringify({ outside: toolName, dir: process.platform === 'win32' ? dir.toLowerCase() : dir });
  return crypto.createHash('sha256').update(subject).digest('hex');
}

/**
 * 该调用是否落在工作区之外。只对**写**类路径工具成立:
 *  - 读(read_file)不弹确认:读无副作用,而 run_command 本来就能读任意路径,为读加确认只是噪音。
 *  - 非路径工具、空 path、strict 模式下已被 jail 拒绝的,都不在这里处理。
 *
 * 沙箱(jailResolve)只负责把相对路径绝对化,越界是否放行由本函数 + 确认面板决定。
 */
function outsideWorkspaceTarget(tool: Tool, args: Record<string, unknown>): { dir: string } | null {
  if (!SANDBOX_PATH_TOOLS.has(tool.name) || tool.name === 'read_file') return null;
  const raw = args.path;
  if (typeof raw !== 'string' || !raw) return null;
  let abs: string;
  try {
    abs = jailResolve(raw);
  } catch {
    return null; // MOCODE_SANDBOX=strict:越界已由 jail 直接拒绝,不必再弹面板
  }
  if (isInsideRoot(abs)) return null;
  return { dir: path.dirname(abs) };
}

export type PermissionChecker = (
  tool: Tool,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  options?: PermissionCheckOptions,
) => Promise<'allow' | 'deny'>;

async function checkPermissionWithSessionGrants(
  runtimeConfig: Pick<Config, 'permissionEnabled' | 'permissionNonInteractiveAllow'>,
  runtimeSessionGrants: PermissionGrant[],
  tool: Tool,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  options: PermissionCheckOptions = {},
): Promise<'allow' | 'deny'> {
  // 合并工具按子操作解析风险(如 memory 的 op=search 只读);拿不到 args 时退回静态等级。
  const risk = getToolRisk(tool, args);
  if (!runtimeConfig.permissionEnabled || risk === 'safe') return 'allow';
  if (signal?.aborted) return 'deny';

  loadPermanent();
  // 工作区外的目标永远要问一次「这个目录」:工具级的「以后不再询问」不能替整块磁盘开口子。
  const outside = outsideWorkspaceTarget(tool, args);
  if (!outside && permanentToolAllows.has(tool.name)) return 'allow';

  // computer 命中敏感内容时强制 once 级确认:type/key/set_value 的文本(URL/密码/支付),
  // 或 click_element 的目标按钮名(删除/发送/支付…)。不看任何授权缓存,也不提供
  // session/项目/永久授权选项——这类动作一旦放行不该沿用到下一次。
  // run_flow 回放内部的单步不再走本函数,所以整条 flow 的敏感判定在启动前一次做完(flow-review.ts)。
  const flowReview = tool.name === 'run_flow' ? reviewFlowRun(args) : undefined;
  const forceOnce =
    (tool.name === 'computer' && computerArgsNeedReview(args)) ||
    (flowReview !== undefined && flowReview.reasons.length > 0);
  // 自动批准覆盖本轮所有常规操作,包括工作区外的写:用户显式选了「自动批准」,跨工作区编辑
  // 就不该再逐个文件点头(否则跨仓库改代码会变成反复弹窗)。仍拦得住的是三道硬闸:
  // strict 沙箱(jail 直接拒绝)、risk=dangerous、forceOnce(computer 敏感内容 / 敏感 flow 步骤)。
  if (options.autoApprove && risk === 'confirm' && !forceOnce) return 'allow';

  const fingerprint = outside ? outsideFingerprint(tool.name, outside.dir) : permissionFingerprint(tool, args);
  const projectRoot = canonicalProjectRoot(options.projectRoot ?? getSandboxRoot() ?? process.cwd());
  if (!forceOnce) {
    if (runtimeSessionGrants.some((grant) => matches(grant, tool.name, fingerprint, projectRoot))) return 'allow';
    if (permanentGrants.some((grant) => matches(grant, tool.name, fingerprint, projectRoot))) return 'allow';
  }

  // CI/pipes must fail closed. Operators can deliberately restore unattended behavior.
  if (!process.stdin.isTTY && !runtimeConfig.permissionNonInteractiveAllow && !options.prompt) return 'deny';
  if (signal?.aborted) return 'deny';

  const onceOption = t('permission.allow');
  const sessionOption = t('permission.allowSessionResource');
  const projectOption = t('permission.allowProjectResource');
  const alwaysOption = t('permission.allowForever');
  const denyOption = t('permission.deny');
  const dangerous = risk === 'dangerous';
  const choices = forceOnce
    ? [onceOption, denyOption]
    : // 工作区外不给「以后不再询问此工具」:那等于一句话开放整块磁盘。
      // 会话/项目级授权仍可记住,但主语是「工具 + 目标目录」(见 outsideFingerprint)。
      outside
      ? [onceOption, sessionOption, projectOption, denyOption]
      : [onceOption, sessionOption, projectOption, alwaysOption, denyOption];

  // 新手首次审批引导:第一次弹出确认面板时附一段说明(每个用户只出现一次,
  // ~/.mocode/config 的 onboarding_approval_hint 标记;读写失败静默,不阻断审批)。
  // run_flow:弹窗展示整条 flow 的步骤摘要(不含 secret 取值)与触发强制确认的原因。
  let detail =
    (flowReview ? flowReview.summary : summarizeArgs(args)) +
    (outside ? `\n\n${t('permission.outsideWorkspace', { dir: outside.dir })}` : '') +
    (dangerous ? `\n\n${t('permission.dangerWarning')}` : '');
  if (forceOnce) {
    detail += flowReview?.reasons.length
      ? `\n\nPer-run approval required:\n${flowReview.reasons.map((r) => `  - ${r}`).join('\n')}`
      : `\n\n${t('permission.computerSensitiveReview')}`;
  }
  const ONBOARDING_KEY = 'onboarding_approval_hint';
  try {
    if (!readConfigFile()[ONBOARDING_KEY]) {
      detail += `\n\n${t('permission.firstTimeHint')}`;
      updateConfigKey(ONBOARDING_KEY, '1');
    }
  } catch {
    // 标记读/写失败 → 视为未展示过:多提示一次无害,少提示也只是回归现状。
  }

  // 显式注入的 prompt(stdio host / bg job)优先;默认走邮件中介——本地按键或邮件回复均可放行,
  // 邮件未配置时 promptWithMail 内部退化为纯本地面板。
  const prompt = options.prompt ?? promptWithMail;
  const result = await prompt({
    type: 'choice',
    title: dangerous
      ? t('permission.dangerTitle', { tool: tool.name })
      : t('permission.confirmTitle', { tool: tool.name }),
    detail,
    options: choices,
    allowCustom: false,
    // dangerous 默认落在「拒绝」:面板一弹出就高亮"允许一次"时,用户顺手回车就把命令放出去了。
    // 放行必须是一次明确的选择(↑↓ 移到某一项,或按数字键),而不是默认项的惯性。
    defaultIndex: dangerous ? choices.indexOf(denyOption) : 0,
  });
  if (signal?.aborted || result.action === 'cancelled' || result.value === denyOption) return 'deny';

  if (result.value === sessionOption) {
    runtimeSessionGrants.push({ tool: tool.name, fingerprint, scope: 'session' });
  } else if (result.value === projectOption) {
    const grant: PermissionGrant = { tool: tool.name, fingerprint, scope: 'project', projectRoot };
    permanentGrants = permanentGrants.filter((item) => !matches(item, tool.name, fingerprint, projectRoot));
    permanentGrants.push(grant);
    if (options.persistProjectGrant !== false) savePermanent();
  } else if (result.value === alwaysOption) {
    permanentToolAllows.add(tool.name);
    if (options.persistProjectGrant !== false) savePermanent();
  }
  return 'allow';
}

/** 兼容入口：显式 config 仍共享进程级 session grants。 */
export function checkPermissionWithConfig(
  runtimeConfig: Pick<Config, 'permissionEnabled' | 'permissionNonInteractiveAllow'>,
  tool: Tool,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  options: PermissionCheckOptions = {},
): Promise<'allow' | 'deny'> {
  return checkPermissionWithSessionGrants(runtimeConfig, sessionGrants, tool, args, signal, options);
}

/** 为独立 RuntimeContext 创建私有 session grants；项目/永久授权仍按原语义进程共享。 */
export function createPermissionChecker(
  runtimeConfig: Pick<Config, 'permissionEnabled' | 'permissionNonInteractiveAllow'>,
  defaultProjectRoot: string,
): PermissionChecker {
  const runtimeSessionGrants: PermissionGrant[] = [];
  return (tool, args, signal, options = {}) =>
    checkPermissionWithSessionGrants(runtimeConfig, runtimeSessionGrants, tool, args, signal, {
      ...options,
      projectRoot: options.projectRoot ?? defaultProjectRoot,
    });
}

/** 默认兼容入口：继续读取进程级 config。独立 RuntimeContext 使用 checkPermissionWithConfig。 */
export function checkPermission(
  tool: Tool,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  options: PermissionCheckOptions = {},
): Promise<'allow' | 'deny'> {
  return checkPermissionWithConfig(config, tool, args, signal, options);
}

export function revokePermanentAllow(toolName: string, fingerprint?: string): void {
  loadPermanent();
  permanentGrants = permanentGrants.filter(
    (grant) => grant.tool !== toolName || (fingerprint !== undefined && grant.fingerprint !== fingerprint),
  );
  if (fingerprint === undefined) permanentToolAllows.delete(toolName);
  savePermanent();
}

export function revokePermanentToolAllow(toolName: string): void {
  loadPermanent();
  permanentToolAllows.delete(toolName);
  savePermanent();
}

export function listPermanentGrants(): PermissionGrant[] {
  return loadPermanent().map((grant) => ({ ...grant }));
}

export function listPermanentToolAllows(): string[] {
  loadPermanent();
  return [...permanentToolAllows].sort();
}

/** Compatibility API: returns tools having any persistent resource or tool-wide grant. */
export function listPermanentAllow(): string[] {
  loadPermanent();
  return [...new Set([...permanentGrants.map((grant) => grant.tool), ...permanentToolAllows])].sort();
}

export function clearSessionPermissionGrants(): void {
  sessionGrants.length = 0;
}

export function resetPermissionGrantsForTests(): void {
  sessionGrants.length = 0;
  permanentGrants = [];
  permanentToolAllows = new Set();
  permanentLoaded = true;
}
