// A 档:零 token 的规则派生候选。
//
// 为什么先有这一档:后台 LLM 请求哪怕再便宜也有往返延迟与失败可能,
// 而「改过哪些文件 / 第几步没做完 / 是不是撞了步数上限」这些事实本轮已经算好、
// 就摆在那里。规则档让候选**永远有东西可显示**,LLM 档只负责把它变得更好。

import { basename } from 'node:path';

/** 一条候选:填进输入框的文本 + 展示用的短标签。 */
export interface Suggestion {
  /** 直接填进输入框的完整文本。 */
  text: string;
  /** 界面上的短标签(缺省用 text 截断)。 */
  label?: string;
  /** 来源:规则派生还是模型补充。 */
  source: 'rules' | 'llm';
}

export interface RuleFacts {
  terminationReason: 'completed' | 'aborted' | 'max_steps' | 'stalled';
  /** 本轮显式编辑过的文件(write_file / edit_file),已按触发顺序去重。 */
  editedFiles: string[];
  /** 失败的 run_command(命令原文 + 可选错误码),最近一条在前。 */
  failedCommands: { command: string; code?: string }[];
  /** 活跃 plan 里未完成的步骤(按顺序)。 */
  openPlanSteps: { no: number; label: string }[];
  /** 本轮用户最后的自然语言请求(用于判断"是不是纯问答轮")。 */
  userText: string;
}

/** 单条候选的最大显示宽度(字符),超出截断。 */
const MAX_LABEL = 42;
const MAX_ITEMS = 3;

function clip(text: string, limit = MAX_LABEL): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** 取文件名的可读形态:相对工作区的路径就是它自己,否则退到 basename。 */
function fileLabel(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  return normalized.includes('/') ? normalized : basename(normalized);
}

/**
 * 按优先级派生候选。顺序即推荐强度:
 *   ① 撞步数上限 → 继续做完(这是最确定的下一步,不需要任何推断)
 *   ② plan 有未完成步骤 → 接着做那一步
 *   ③ 有失败命令 → 修报错
 *   ④ 改过文件 → 补测试 / 复查改动
 * 每条都是祈使句,用户回车即可执行;没有可说的就不硬凑(返回空数组)。
 */
export function deriveRuleSuggestions(facts: RuleFacts): Suggestion[] {
  const out: Suggestion[] = [];
  const push = (text: string, label?: string): void => {
    if (out.length >= MAX_ITEMS) return;
    const key = text.trim();
    if (!key) return;
    if (out.some((item) => item.text === key)) return;
    out.push({ text: key, label: clip(label ?? key), source: 'rules' });
  };

  if (facts.terminationReason === 'max_steps') {
    push('继续把刚才没做完的部分做完', '继续未完成的部分');
  }

  const step = facts.openPlanSteps[0];
  if (step) {
    push(`把计划第 ${step.no} 步「${step.label}」做完`, `做第 ${step.no} 步:${step.label}`);
  }

  const failed = facts.failedCommands[0];
  if (failed) {
    push(`修一下 \`${failed.command}\` 报的错`, `修 \`${failed.command}\` 的报错`);
  }

  const edited = facts.editedFiles.filter(Boolean);
  if (edited.length > 0) {
    const files = edited.slice(0, 3).map(fileLabel);
    const joined = files.join(', ');
    push(`给 ${joined} 补上测试`, `给 ${joined} 补测试`);
    if (edited.length > 0) {
      push(`复查一下 ${joined} 的改动`, `复查 ${joined} 的改动`);
    }
  }

  // 用户本轮是纯问答(没触发任何编辑)且没有别的线索时,不硬凑候选。
  return out;
}
