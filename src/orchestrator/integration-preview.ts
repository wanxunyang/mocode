/**
 * 合入预览与凭证：把「先看清单、再点头」拆成两个可校验的步骤。
 *
 * 为什么需要 `previewToken`：预览与真正写盘之间隔着人看清单的时间，期间目标工作区可能被
 * 改脏、lane 可能被重新打开、patch 可能被删除。只凭客户端记住的「我预览过」就合入，
 * 等于把一次可能冲突的写盘交给过期的判断。
 *
 * 凭证内容 = Run 序号 + 每个 lane 的归档状态 + patch 文件指纹 + 计划里的文件清单。
 * 任何一项变化都会让重新计算出的 token 与旧的不同，于是 `integrate_apply` 直接拒绝
 * （错误码 `INTEGRATION_STALE`），让人重看一遍清单。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { planIntegration, type IntegrationPlan } from './integrate.js';
import type { RunViewIntegration } from '@mocode/protocol/supervisor';
import type { OrchestrationRun } from './types.js';

function fingerprint(file: string | undefined): string {
  if (!file) return '-';
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${Math.floor(stat.mtimeMs)}`;
  } catch {
    // 文件不在磁盘上本身就是一种状态：「预览时还有、现在没了」必须改变 token。
    return 'missing';
  }
}

/** 计划与账本的稳定摘要。字段顺序写死，不依赖对象键序。 */
function digest(run: OrchestrationRun, plan: IntegrationPlan): string {
  const payload = {
    runId: run.id,
    sequence: run.sequence,
    status: run.status,
    lanes: Object.values(run.lanes ?? {})
      .map((lane) => ({
        id: lane.id,
        workspaceRoot: lane.workspaceRoot,
        mode: lane.mode ?? 'worktree',
        closed: lane.closed ? lane.closed.reason : null,
        patch: fingerprint(lane.closed?.patchPath),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    targets: plan.targets
      .map((target) => ({
        root: target.workspaceRoot,
        lanes: target.lanes
          .map((lane) => ({ id: lane.laneId, status: lane.status, files: lane.files, error: lane.error ?? null }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      }))
      .sort((a, b) => a.root.localeCompare(b.root)),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32);
}

export interface IntegrationPreview {
  /** 预览凭证；apply 时必须原样带回。 */
  token: string;
  /** 界面展示用的计划，`state` 固定为 preview。 */
  view: RunViewIntegration;
}

/**
 * 生成预览：**只跑计划，不写工作区**。
 *
 * 注意本函数的前提是 lane 已经关闭（`prepare_integration` 会先关 lane）。开着的 lane
 * 现场还在变，`planIntegration` 会把它们标成 `not-closed`，界面据此提示「先收工」。
 */
export function buildIntegrationPreview(run: OrchestrationRun): IntegrationPreview {
  const plan = planIntegration(run);
  const token = digest(run, plan);
  const lanes = plan.targets.flatMap((target) =>
    target.lanes.map((lane) => ({
      laneId: lane.laneId,
      status: lane.status,
      files: [...lane.files],
      ...(lane.error ? { error: lane.error } : {}),
    })),
  );
  return {
    token,
    view: {
      state: 'preview',
      previewToken: token,
      createdAt: new Date().toISOString(),
      lanes,
      warnings: [...plan.warnings],
      writtenFiles: [],
    },
  };
}

/**
 * 校验预览是否仍然有效，并返回**当前**的计划。
 *
 * 返回计划而不是布尔值：调用方拿到的一定是与 token 对应（刚刚重新计算过）的那份，
 * 不会出现「校验通过、写盘却用了旧计划」的缝隙。
 */
export function verifyIntegrationPreview(
  run: OrchestrationRun,
  token: string,
): { ok: true; plan: IntegrationPlan } | { ok: false; currentToken: string } {
  const plan = planIntegration(run);
  const current = digest(run, plan);
  return current === token ? { ok: true, plan } : { ok: false, currentToken: current };
}

/** 真实合入后把结果折成界面能读的形态（逐 lane 保留失败原因，不只给一个布尔）。 */
export function integrationViewFromResults(
  plan: IntegrationPlan,
  results: ReadonlyArray<{ workspaceRoot: string; status: string; files: string[]; error?: string }>,
  applied: boolean,
): RunViewIntegration {
  const writtenFiles = [...new Set(results.flatMap((item) => item.files))].sort();
  const failed = results.some((item) => item.status === 'failed');
  const skipped = results.some((item) => item.status === 'skipped');
  return {
    state: failed ? 'failed' : applied ? (skipped ? 'partial' : 'applied') : 'preview',
    createdAt: new Date().toISOString(),
    lanes: plan.targets.flatMap((target) =>
      target.lanes.map((lane) => ({
        laneId: lane.laneId,
        status: lane.status,
        files: [...lane.files],
        ...(lane.error ? { error: lane.error } : {}),
      })),
    ),
    warnings: [...plan.warnings],
    writtenFiles,
  };
}
