import type { Tool, ToolCapabilities } from '../types.js';
import { installBuiltinTools } from '../registry.js';
import { readFileTool } from './read-file.js';
import { screenshotTool } from './screenshot.js';
import { selectionHint } from './efficiency.js';
import { writeFileTool } from './write-file.js';
import { editFileTool } from './edit-file.js';
import { runCommandTool } from './run-command.js';
import { devServerTool } from './dev-server.js';
import { codeReviewTool } from './code-review.js';
import { browserTool } from './browser.js';
import { globTool } from './glob.js';
import { grepTool } from './grep.js';
import { webSearchTool } from './web-search.js';
import { webFetchTool } from './web-fetch.js';
import { useSkillTool } from './use-skill.js';
import { runSkillTool } from './run-skill.js';
import { askHumanTool } from './ask-human.js';
import { planUpdateTool } from './plan-update.js';
import { noteAppendTool } from './note-append.js';
import { memoryTool } from './memory.js';
import { subAgentTool } from './task.js';
import { arenaTool } from './arena.js';
import { messageBusTool } from './message-bus.js';
import { computerTool } from './computer.js';
import { runFlowTool } from './run-flow.js';
import { sessionSearchTool } from './session-search.js';
import { renderUiTool } from './render-ui.js';
import { searchToolsTool } from './search-tools.js';
import { deferExecuteTool } from './defer-execute.js';

import { generateImageTool, generateVideoTool } from './media.js';

const pathResource = (args: Record<string, unknown>): string[] =>
  typeof args.path === 'string' && args.path ? [`file:${args.path}`] : ['workspace'];
const workspaceResource = (): string[] => ['workspace'];
const memoryResource = (): string[] => ['memory-store'];

/**
 * 所有内置工具:name → 工具。**单一事实源**。
 *
 * 加新工具:在本目录新建 `xxx.ts` 导出一个 Tool,在这张表里加一行,再到下面的 CAPABILITIES
 * 声明能力。两处漏任一处都是**编译错误**(`CAPABILITIES` 的键类型是 `keyof typeof BUILTIN_TOOLS`),
 * 不再依赖「加工具时记得改两处」的人为约定。
 *
 * 顺序即注册顺序(Object.keys 保持插入顺序)。原先数组 + 能力表两份清单分开维护,
 * 漏一行会造成「工具存在但能力查不到 → 运行期静默降级成 unknown/serial」——这条路径现在编译期断开。
 *
 * memory_* 始终注册进 registry（JSONL store 仍为懒加载）；MEMORY_ENABLED=false 时
 * getRuntimeDisabledTools() 把它们从每 step 的 schema 里剔除（capability veto）。
 * 未设 env 的旧嵌入调用仍走 legacy profile 过滤。
 */
export const BUILTIN_TOOLS = {
  read_file: readFileTool,
  screenshot: screenshotTool,
  write_file: writeFileTool,
  edit_file: editFileTool,
  run_command: runCommandTool,
  dev_server: devServerTool,
  code_review: codeReviewTool,
  browser: browserTool,
  glob: globTool,
  grep: grepTool,
  web_search: webSearchTool,
  web_fetch: webFetchTool,
  use_skill: useSkillTool,
  run_skill: runSkillTool,
  ask_human: askHumanTool,
  plan_update: planUpdateTool,
  note_append: noteAppendTool,
  memory: memoryTool,
  'sub-agent': subAgentTool,
  arena: arenaTool,
  message_bus: messageBusTool,
  computer: computerTool,
  run_flow: runFlowTool,
  session_search: sessionSearchTool,
  render_ui: renderUiTool,
  generate_image: generateImageTool,
  generate_video: generateVideoTool,
  search_tools: searchToolsTool,
  defer_execute: deferExecuteTool,
} as const satisfies Record<string, Tool>;

/** 内置工具名的字面量联合。新增工具自动进入这个类型,无需手工同步。 */
export type BuiltinToolName = keyof typeof BUILTIN_TOOLS;

/**
 * 导出供审计测试:能力声明是单一事实源,测试直接断言这张表(而非重新枚举一遍工具名)。
 * 键类型是 `BuiltinToolName` —— 漏声明/多声明都是编译错误。
 */
export const CAPABILITIES: Record<BuiltinToolName, ToolCapabilities> = {
  read_file: { effect: 'read', concurrency: 'parallel', resources: pathResource },
  screenshot: { effect: 'process', concurrency: 'serial', resources: workspaceResource, supportsAbort: true },
  write_file: {
    effect: 'write',
    concurrency: 'resource-locked',
    resources: pathResource,
    delegatesResourceLocks: true,
  },
  edit_file: { effect: 'write', concurrency: 'resource-locked', resources: pathResource, delegatesResourceLocks: true },
  run_command: { effect: 'process', concurrency: 'serial', resources: workspaceResource, supportsAbort: true },
  // 后台进程与浏览器会话跨调用存活；串行执行避免同一页面/服务被并发操作。
  dev_server: { effect: 'process', concurrency: 'serial', resources: workspaceResource, supportsAbort: true },
  code_review: { effect: 'network', concurrency: 'serial', resources: () => [] },
  browser: { effect: 'process', concurrency: 'serial', resources: workspaceResource },
  // glob/grep 不取任何资源锁:读枚举容忍命令执行期间的瞬时不一致(一次目录扫描的结果
  // 本来就无事务语义),换取「一条 run_command/dev_server 持 workspace 写锁期间,只读
  // 枚举与并行子 agent 的读不被全面压制」。网络只读同理不锁。
  //
  // read_file 不在此列:它取 file:<path> 读锁(读单个**已知**文件,与目录枚举的
  // 瞬时不一致不同层级)。2026-10-05 起 resource-lock 的 requestConflicts 放行了
  // 「workspace 写锁 vs 资源读锁」这一格,所以 run_command 期间 read_file 不再排队;
  // 但 read_file 仍与 write_file/edit_file 的 file 写锁互斥(见 resource-lock.ts 的冲突矩阵)。
  glob: { effect: 'read', concurrency: 'parallel', resources: (): string[] => [], supportsAbort: true },
  grep: { effect: 'read', concurrency: 'parallel', resources: (): string[] => [], supportsAbort: true },
  // 网络只读查询:无副作用,可安全重复执行 → idempotent 让 runtime 对瞬时失败(429/5xx/超时/
  // 网络抖动)自动退避重试,省掉模型「再发一轮 tool call 自救」的往返。写/进程类工具绝不置此位。
  web_search: { effect: 'network', concurrency: 'parallel', supportsAbort: true, idempotent: true },
  web_fetch: { effect: 'network', concurrency: 'parallel', supportsAbort: true, idempotent: true },
  use_skill: { effect: 'read', concurrency: 'serial' },
  run_skill: { effect: 'process', concurrency: 'serial', delegatesResourceLocks: true, supportsAbort: true },
  ask_human: { effect: 'read', concurrency: 'serial' },
  // plan_update 只写内部 notes.md(session 工作面),不作为用户代码 mutation 追踪/回滚/diff;
  // 串行即可(调用不频繁),固定资源键让并发调用排队。
  plan_update: { effect: 'write', concurrency: 'serial', resources: () => ['session-notepad'] },
  // note_append 与 plan_update 同款:只写内部 notes.md 笔记段,不作 project mutation 追踪/diff/回滚;串行 + 固定资源键排队。
  note_append: { effect: 'write', concurrency: 'serial', resources: () => ['session-notepad'] },
  // 合并后的记忆工具:静态声明取最保守(写/串行);只读 op(search/list)由
  // Tool.resolveCapabilities 按参数覆写为 read 能力,这里只是拿不到参数时的缺省值。
  memory: { effect: 'write', concurrency: 'serial', resources: memoryResource },
  // session_search 只读归档索引,纯本地无副作用;串行(每次重建 BM25 索引,避免并发交错)。
  session_search: { effect: 'read', concurrency: 'serial' },
  // computer 桌面操控:桌面状态全局唯一,任何两个 computer 调用都不允许并发;
  // effect=process(不写工作区文件,不触发 rollback/diff 追踪),supportsAbort 中断长 wait/拖拽。
  computer: { effect: 'process', concurrency: 'serial', resources: () => ['desktop'], supportsAbort: true },
  // run_flow 回放录制的桌面流程:内部直接驱动 computer,同样独占 desktop 资源,可中断。
  run_flow: { effect: 'process', concurrency: 'serial', resources: () => ['desktop'], supportsAbort: true },
  // sub-agent 与主 agent 同权,直接写工作区(无 overlay)。编排器本身不持锁——锁由嵌套工具
  // 各自获取,否则子 agent 内的 run_command 会等父持有的 workspace 锁而自锁。
  // parallelOrchestration:同一轮派发的多个子 agent 按 subAgentConcurrency 上限成批并行
  // (调度见 tool-helpers.isParallelOrchestrationCall 与 run-coordinator 的编排批);
  // isResourceLockedCall 仍显式排除 sub-agent,使其不混入 file-mutation 批。
  'sub-agent': {
    effect: 'write',
    concurrency: 'resource-locked',
    delegatesResourceLocks: true,
    parallelOrchestration: true,
    supportsAbort: true,
  },
  // arena:一次调用内部并行 spawnAgent 出多个候选 + 一次 judge(见 ./arena.ts)。与 sub-agent 同理:
  // 资源锁委派给内层 spawn 出的工具,否则 arena 自持 workspace 写锁会与候选内 run_command 自锁;
  // 候选直接写共享工作区 → effect=write;它是单个工具调用,不置 parallelOrchestration(那是跨调用批)。
  arena: { effect: 'write', concurrency: 'serial', delegatesResourceLocks: true, supportsAbort: true },
  // message_bus:读写 .mocode/bus 下的内部消息文件(send 写 / inbox·ack·history 多为读),不触碰
  // 项目代码;用独立 message-bus 资源键串行(类比 memory-store),不作项目 mutation 追踪/回滚。
  message_bus: { effect: 'write', concurrency: 'serial', resources: () => ['message-bus'] },
  // render_ui 只写 .mocode/previews/ 下的内部预览文件，不碰用户代码、不作 mutation 追踪/回滚；
  // 串行 + 固定资源键排队（与 plan_update/note_append 同款）。
  generate_image: { effect: 'write', concurrency: 'serial', supportsAbort: true },
  generate_video: { effect: 'write', concurrency: 'serial', supportsAbort: true },
  render_ui: { effect: 'write', concurrency: 'serial', resources: () => ['ui-preview'] },
  // search_tools 纯读 registry 元数据，无副作用；串行即可。
  search_tools: { effect: 'read', concurrency: 'serial' },
  // defer_execute 通用执行壳：资源锁/回滚/mutation 由内层工具自行获取（同 arena/sub-agent）。
  defer_execute: { effect: 'write', concurrency: 'serial', delegatesResourceLocks: true, supportsAbort: true },
};

/**
 * 所有内置工具均携带显式能力。键类型已在编译期保证一一对应;
 * registry 的 unknown/serial 兜底只作纵深防御(外部注入的 MCP 工具没有静态能力表)。
 */
export const builtinTools: Tool[] = (Object.keys(BUILTIN_TOOLS) as BuiltinToolName[]).map((name) => ({
  ...BUILTIN_TOOLS[name],
  description: BUILTIN_TOOLS[name].description + selectionHint(name, CAPABILITIES[name]),
  capabilities: CAPABILITIES[name],
}));

// 自注册:registry 不再顶层 import builtins(破模块循环,见 registry.ts 顶部注释),改为本模块
// 初始化时把官方默认工具包注入注册表。registry→builtins 边已断,此处调 installBuiltinTools 时
// registry 模块必已完成求值,无 TDZ 风险。装配方(CLI/stdio host/eval/测试)import 本模块即完成装配。
installBuiltinTools(builtinTools);
