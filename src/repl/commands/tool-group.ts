/**
 * 各工具簇的 capability gate 命令组：/subagent · /fe(/frontend) · /cu(/computer) ·
 * /mcp · /memory_switch · /memory_status。
 *
 * 工具面是静态的：on 让该簇进 registry 可见集，off 写入 env=false 并被
 * getRuntimeDisabledTools() 从每 step 的 schema 里剔除（硬否决）。不存在 per-turn 路由，
 * refreshChatTools 只为未传 toolsOverride 的 legacy 嵌入路径维护 chatTools 快照。
 * MCP 仍负责真实连接生命周期；memory 开关还控制索引。
 */
import * as layout from '../../ui/layout.js';
import { ui } from '../../ui/theme.js';
import { bannerLines } from '../../ui/render.js';
import { t } from '../../i18n/index.js';
import {
  isSubAgentRouteAllowed,
  updateSubAgentConfig,
  isFrontendRouteAllowed,
  updateFrontendToolsConfig,
  isComputerUseRouteAllowed,
  updateComputerUseConfig,
  isMcpEnabled,
  updateMcpConfig,
  isMemoryEnabled,
  isMemoryRouteAllowed,
  updateMemoryConfig,
  visionKeep,
  visionBatch,
} from '../../config/index.js';
import { updateConfigKey, CONFIG_PATH } from '../../config/file.js';
import { getAgentMode } from '../../agent/mode.js';
import { refreshChatTools } from '../../llm/index.js';
import { captureMemoryBaseline } from '../../memory/index.js';
import { syncSystemMessage } from '../../prompt/system-prompt.js';
import { registerToolsExtension } from '../../tools/registry.js';
import { initializeAllMcp, getMcpTools, closeAllMcp } from '../../mcp/index.js';
import { unhandled, next, type CommandHandler } from './types.js';

export const toolGroupCommands: CommandHandler[] = [
  // /subagent [status|on|off] — orchestration 簇的兼容 capability gate。
  (ctx) => {
    const { line } = ctx;
    if (line !== '/subagent' && !line.startsWith('/subagent ')) return unhandled();
    const arg = line.startsWith('/subagent ') ? line.slice('/subagent '.length).trim().toLowerCase() : 'status';
    if (arg === '' || arg === 'status') {
      const enabled = isSubAgentRouteAllowed();
      const state = t(enabled ? 'subagent.stateOn' : 'subagent.stateOff');
      layout.contentWrite(
        `${ui.accent}${t('subagent.status', { state })}${ui.reset}\n` +
          `${ui.dim}MOCODE_SUBAGENT_ENABLED=${enabled ? 'true' : 'false'} · ${CONFIG_PATH}${ui.reset}\n`,
      );
      return next();
    }
    if (arg !== 'on' && arg !== 'off') {
      layout.contentWrite(`${ui.yellow}${t('subagent.usage')}${ui.reset}\n`);
      return next();
    }
    const enabled = arg === 'on';
    if (enabled !== isSubAgentRouteAllowed()) {
      updateSubAgentConfig(enabled);
      updateConfigKey('MOCODE_SUBAGENT_ENABLED', enabled ? 'true' : 'false');
      refreshChatTools();
      syncSystemMessage(ctx.history, ctx.buildSystemMessage(getAgentMode() === 'plan'));
      layout.rewriteBanner(bannerLines(ctx.banner()));
    }
    layout.contentWrite(
      `${enabled ? ui.green : ui.yellow}${t(enabled ? 'subagent.changedOn' : 'subagent.changedOff')}${ui.reset}\n`,
    );
    return next();
  },

  // /fe|/frontend [status|on|off] — browser-debug + desktop-observe 的兼容 gate。
  // 图片读取(read_file 魔数分流)是 common 工具,不受此开关影响。
  (ctx) => {
    const { line } = ctx;
    const isFe = line === '/fe' || line.startsWith('/fe ') || line === '/frontend' || line.startsWith('/frontend ');
    if (!isFe) return unhandled();
    const raw = line.startsWith('/fe ')
      ? line.slice('/fe '.length)
      : line.startsWith('/frontend ')
        ? line.slice('/frontend '.length)
        : line === '/frontend'
          ? ''
          : line.slice('/fe'.length);
    const arg = raw.trim().toLowerCase();
    if (arg === '' || arg === 'status') {
      const enabled = isFrontendRouteAllowed();
      const state = t(enabled ? 'fe.stateOn' : 'fe.stateOff');
      layout.contentWrite(
        `${ui.accent}${t('fe.status', { state })}${ui.reset}\n` +
          `${ui.dim}MOCODE_FRONTEND_TOOLS_ENABLED=${enabled ? 'true' : 'false'} · ${CONFIG_PATH}${ui.reset}\n`,
      );
      return next();
    }
    if (arg !== 'on' && arg !== 'off') {
      layout.contentWrite(`${ui.yellow}${t('fe.usage')}${ui.reset}\n`);
      return next();
    }
    const enabled = arg === 'on';
    if (enabled !== isFrontendRouteAllowed()) {
      updateFrontendToolsConfig(enabled);
      updateConfigKey('MOCODE_FRONTEND_TOOLS_ENABLED', enabled ? 'true' : 'false');
      refreshChatTools();
      syncSystemMessage(ctx.history, ctx.buildSystemMessage(getAgentMode() === 'plan'));
      layout.rewriteBanner(bannerLines(ctx.banner()));
    }
    layout.contentWrite(
      `${enabled ? ui.green : ui.yellow}${t(enabled ? 'fe.changedOn' : 'fe.changedOff')}${ui.reset}\n`,
    );
    return next();
  },

  // /cu|/computer [status|on|off] — computer-control 的高危 capability gate。
  // on 让 computer-control 进工具表；每个动作仍经过权限门，plan 永远过滤。
  async (ctx) => {
    const { line } = ctx;
    const isCu = line === '/cu' || line.startsWith('/cu ') || line === '/computer' || line.startsWith('/computer ');
    if (!isCu) return unhandled();
    const raw = line.startsWith('/cu ')
      ? line.slice('/cu '.length)
      : line.startsWith('/computer ')
        ? line.slice('/computer '.length)
        : line === '/computer'
          ? ''
          : line.slice('/cu'.length);
    const arg = raw.trim().toLowerCase();
    if (arg === 'guide' || arg === 'guide off') {
      const { setComputerGuide, isComputerGuide } = await import('../../runtime/input-takeover.js');
      const enabled = arg === 'guide';
      if (enabled !== isComputerGuide()) {
        const { resetComputerState } = await import('../../tools/builtins/computer.js');
        setComputerGuide(enabled);
        resetComputerState();
      }
      layout.contentWrite(`${t(enabled ? 'cu.guide' : 'cu.guideOff')}\n`);
      return next();
    }
    if (arg === '' || arg === 'status') {
      const { isComputerGuide } = await import('../../runtime/input-takeover.js');
      if (isComputerGuide()) layout.contentWrite(`${t('cu.guide')}\n`);
      const enabled = isComputerUseRouteAllowed();
      const state = t(enabled ? 'cu.stateOn' : 'cu.stateOff');
      layout.contentWrite(
        `${ui.accent}${t('cu.status', { state })}${ui.reset}\n` +
          `${ui.dim}MOCODE_COMPUTER_USE_ENABLED=${enabled ? 'true' : 'false'} · ${CONFIG_PATH}${ui.reset}\n`,
      );
      // 埋点基线:优化前后都要能报出 p50/p95,否则「快了」只是感觉。
      try {
        const { getComputerMetrics } = await import('../../tools/builtins/computer.js');
        const s = getComputerMetrics();
        if (s.count > 0) {
          const kb = (s.avgBytes / 1024).toFixed(0);
          layout.contentWrite(
            `${ui.dim}${s.count} calls · total p50 ${s.totalP50}ms / p95 ${s.totalP95}ms · ` +
              `capture p50 ${s.captureP50}ms · ${kb}KB/frame · ` +
              `dedup ${(s.skippedRatio * 100).toFixed(0)}%${ui.reset}\n`,
          );
          // 按动作拆开:新动作(inspect / wait_until / 窗口类)单独对比基线,不被截图类动作的分位数淹没。
          const rows = Object.entries(s.byAction)
            .sort((a, b) => b[1].count - a[1].count)
            .map(([action, v]) => `${action} ×${v.count} p50 ${v.p50}ms / p95 ${v.p95}ms`);
          if (rows.length > 0) layout.contentWrite(`${ui.dim}${rows.join(' · ')}${ui.reset}\n`);
        }
      } catch {
        // 埋点不可用时不影响状态输出。
      }
      // 视觉窗口:本地延时是线性项,图像二次增长才是长 GUI 任务的爆点,必须与延时分开暴露。
      // 看点是「在途帧数停在 [keep, keep+batch-1] 不随步数涨」+「dropped 在涨(证明窗口真的在剪)」。
      try {
        const { visionWindowStats, getVisionWindowTelemetry } = await import('../../context/vision-window.js');
        const vw = visionWindowStats(ctx.history);
        if (vw.images > 0) {
          const tel = getVisionWindowTelemetry();
          layout.contentWrite(
            `${ui.dim}${t('cu.visionWindow', {
              frames: vw.frames,
              images: vw.images,
              tokens: vw.imageTokens,
              keep: visionKeep(),
              batch: visionBatch(),
              dropped: tel.framesDropped,
            })}${ui.reset}\n`,
          );
        }
      } catch {
        // 同上:面板指标不可用不影响状态输出。
      }
      // GUI 动作台账(L2):与窗口指标并列。台账是时间轴(做过什么),窗口是空间轴(最新几帧),
      // 二者都不显示时说明本会话还没跑过 computer。
      try {
        const { countGuiActions } = await import('../../session/gui-actions.js');
        const ledgerCount = countGuiActions();
        if (ledgerCount > 0) {
          layout.contentWrite(`${ui.dim}${t('cu.actionLedger', { count: ledgerCount })}${ui.reset}\n`);
        }
      } catch {
        // 台账不可读不影响状态输出。
      }
      return next();
    }
    if (arg !== 'on' && arg !== 'off') {
      layout.contentWrite(`${ui.yellow}${t('cu.usage')}${ui.reset}\n`);
      return next();
    }
    const enabled = arg === 'on';
    if (enabled !== isComputerUseRouteAllowed()) {
      updateComputerUseConfig(enabled);
      updateConfigKey('MOCODE_COMPUTER_USE_ENABLED', enabled ? 'true' : 'false');
      refreshChatTools();
      syncSystemMessage(ctx.history, ctx.buildSystemMessage(getAgentMode() === 'plan'));
      layout.rewriteBanner(bannerLines(ctx.banner()));
    }
    if (!enabled) {
      // 常驻 PowerShell 进程(注入 / 抓屏)不会随主进程自动退出(Windows 尤其),关开关时必须
      // 显式回收,否则每次 /cu off 都留一组孤儿进程。差分基准帧与几何缓存也一并清掉。
      try {
        const [{ disposeInputInjector }, { disposeCaptureService }, { disposeUiaService }, { resetComputerState }] =
          await Promise.all([
            import('../../runtime/input-injector.js'),
            import('../../runtime/screen-capture-service.js'),
            import('../../runtime/uia-service.js'),
            import('../../tools/builtins/computer.js'),
          ]);
        await disposeInputInjector();
        await disposeCaptureService();
        await disposeUiaService();
        resetComputerState();
      } catch {
        // 从未启动过常驻进程:dispose 是空操作,忽略。
      }
    }
    layout.contentWrite(
      `${enabled ? ui.green : ui.yellow}${t(enabled ? 'cu.changedOn' : 'cu.changedOff')}${ui.reset}\n`,
    );
    return next();
  },

  // /mcp [status|on|off] — 唯一带 async 副作用的开关(on 连 MCP,off 断)。
  async (ctx) => {
    const { line } = ctx;
    if (line !== '/mcp' && !line.startsWith('/mcp ')) return unhandled();
    const arg = line.startsWith('/mcp ') ? line.slice('/mcp '.length).trim().toLowerCase() : 'status';
    if (arg === '' || arg === 'status') {
      const enabled = isMcpEnabled();
      const state = t(enabled ? 'mcp.stateOn' : 'mcp.stateOff');
      layout.contentWrite(
        `${ui.accent}${t('mcp.status', { state })}${ui.reset}\n` +
          `${ui.dim}MOCODE_MCP_ENABLED=${enabled ? 'true' : 'false'} · ${CONFIG_PATH}${ui.reset}\n` +
          `${ui.dim}${t('mcp.restartHint')}${ui.reset}\n`,
      );
      return next();
    }
    if (arg !== 'on' && arg !== 'off') {
      layout.contentWrite(`${ui.yellow}${t('mcp.usage')}${ui.reset}\n`);
      return next();
    }
    const enabled = arg === 'on';
    if (enabled === isMcpEnabled()) {
      layout.contentWrite(
        `${ui.dim}${t('mcp.unchanged', { state: t(enabled ? 'mcp.stateOn' : 'mcp.stateOff') })}${ui.reset}\n`,
      );
      return next();
    }
    updateMcpConfig(enabled);
    updateConfigKey('MOCODE_MCP_ENABLED', enabled ? 'true' : 'false');
    if (enabled) {
      await initializeAllMcp();
      registerToolsExtension('mcp', getMcpTools());
    } else {
      await closeAllMcp();
      registerToolsExtension('mcp', []);
    }
    refreshChatTools();
    syncSystemMessage(ctx.history, ctx.buildSystemMessage(getAgentMode() === 'plan'));
    layout.rewriteBanner(bannerLines(ctx.banner()));
    layout.contentWrite(
      `${enabled ? ui.green : ui.yellow}${t(enabled ? 'mcp.changedOn' : 'mcp.changedOff')}${ui.reset}\n`,
    );
    return next();
  },

  // /memory_switch [on|off|status] · /memory_status — 同时管理 memory route gate 与 Memory Index。
  // 无参切换；status 明确区分“可被路由”和“索引/反思已启用”，避免 unset 状态被误报为禁用。
  (ctx) => {
    const { line } = ctx;
    const isMemSwitch =
      line === '/memory_switch' ||
      line.startsWith('/memory_switch ') ||
      line === '/memory_status' ||
      line.startsWith('/memory_status ');
    if (!isMemSwitch) return unhandled();
    try {
      const switchArg = line.startsWith('/memory_switch ')
        ? line.slice('/memory_switch '.length).trim().toLowerCase()
        : '';
      const showStatus = line === '/memory_status' || line.startsWith('/memory_status ') || switchArg === 'status';
      if (showStatus) {
        const routeAllowed = isMemoryRouteAllowed();
        const indexEnabled = isMemoryEnabled();
        layout.contentWrite(
          `${ui.accent}${t('memory.routeStatus', {
            state: t(routeAllowed ? 'memory.stateAllowed' : 'memory.stateBlocked'),
          })}${ui.reset}\n` +
            `${ui.accent}${t('memory.indexStatus', {
              state: t(indexEnabled ? 'memory.stateEnabled' : 'memory.stateDisabled'),
            })}${ui.reset}\n`,
        );
        layout.contentWrite(
          `${ui.dim}${t('memory.source', {
            value: process.env.MEMORY_ENABLED ?? '<unset>',
            path: CONFIG_PATH,
          })}${ui.reset}\n` + `${ui.dim}${t('memory.statusHint')}${ui.reset}\n`,
        );
        return next();
      }

      let nextEnabled: boolean;
      if (switchArg === '') {
        nextEnabled = !isMemoryEnabled();
      } else if (['on', 'true', '1', 'yes', 'y', 'enable', 'enabled'].includes(switchArg)) {
        nextEnabled = true;
      } else if (['off', 'false', '0', 'no', 'n', 'disable', 'disabled'].includes(switchArg)) {
        nextEnabled = false;
      } else {
        layout.contentWrite(`${ui.yellow}${t('memory.usage')}${ui.reset}\n`);
        return next();
      }

      const indexEnabled = isMemoryEnabled();
      const routeAllowed = isMemoryRouteAllowed();
      const alreadyAligned = nextEnabled ? indexEnabled && routeAllowed : !indexEnabled && !routeAllowed;
      if (alreadyAligned) {
        layout.contentWrite(
          `${ui.dim}${t('memory.unchanged', {
            state: t(nextEnabled ? 'memory.stateEnabled' : 'memory.stateDisabled'),
          })}${ui.reset}\n`,
        );
        return next();
      }

      updateMemoryConfig(nextEnabled);
      updateConfigKey('MEMORY_ENABLED', nextEnabled ? 'true' : 'false');
      // capability gate 读 env；legacy chatTools 快照同步刷新。
      refreshChatTools();
      // R17:开关是会话边界。开启时**必须**重拍尾注基线——否则关闭期间没人拍基线,
      // 此刻库里的全部存量条目都会被当成「本会话新学到的」一次性集中播报(最多 3 条),
      // 而它们其实早就在 Memory Index 里了。关闭时也拍一次:重新开启后基线才是新的。
      captureMemoryBaseline();
      syncSystemMessage(ctx.history, ctx.buildSystemMessage(getAgentMode() === 'plan'));
      layout.contentWrite(
        `${nextEnabled ? ui.green : ui.yellow}${t(nextEnabled ? 'memory.changedOn' : 'memory.changedOff')}${ui.reset}\n`,
      );
      layout.contentWrite(
        `${ui.dim}${t('memory.saved', {
          path: CONFIG_PATH,
          value: nextEnabled ? 'true' : 'false',
        })}${ui.reset}\n`,
      );
      // 即时刷新 banner；当前已发出的 immutable policy snapshot 不受影响。
      // （memory 开关联动由上面的 captureMemoryBaseline 处理,不再重建 history[0] 之外的东西。）
      layout.rewriteBanner(bannerLines(ctx.banner()));
    } catch (error) {
      layout.contentWrite(
        `${ui.red}${t('memory.failed', { error: error instanceof Error ? error.message : String(error) })}${ui.reset}\n`,
      );
    }
    return next();
  },
];
