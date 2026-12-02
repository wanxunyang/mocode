import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { unifiedFileDiff } from '../../changeset/unified-diff.js';
import { jailResolve } from '../../sandbox/index.js';
import {
  commitChangeSet,
  contentHash,
  createChangeSet,
  normalizeContentHash,
  summarizeChangeSet,
} from '../../changeset/index.js';
import { isProbablyBinary } from '../../attachments/image.js';
import type { Tool, ToolOutcome } from '../types.js';
import { formatNumberedLines } from './read-file.js';

/** 二进制嗅探只需文件头,与 read_file / write_file 同口径(16KB)。 */
const SNIFF_BYTES = 16 * 1024;
// 复用已有 diff 渲染，只给模型回传完整的小补丁。大文件免去额外的全文拆行。
const MAX_PREVIEW_INPUT_CHARS = 256 * 1024;
const MAX_PREVIEW_CHARS = 2000;
const MAX_CONFLICT_CANDIDATES = 2;
const MAX_CONFLICT_EVIDENCE_CHARS = 2400;

function conflict(path: string, details: string, evidence?: { excerpts: string; next: string }): ToolOutcome {
  const recovery = evidence
    ? `${evidence.next} If the target is still unclear, use read_file on the affected range.\n${evidence.excerpts}`
    : 'Use read_file on the affected range of this exact path and copy the latest text and hash before editing again.';
  return {
    status: 'error',
    code: 'CHANGE_CONFLICT',
    retryable: false,
    changedFiles: [],
    staleFiles: [path],
    output: `CHANGE_CONFLICT: ${path} was not changed. ${details} Do not retry these arguments. ${recovery}`,
  };
}

/**
 * 参数本身不成立(没有任何编辑内容),与「内容冲突」是两件事:文件没被读过也不该被标
 * stale,更不该让模型以为重读一遍就能解决。必须换成明确的参数错误码,并说明缺什么。
 */
function invalidArguments(path: string, details: string): ToolOutcome {
  return {
    status: 'error',
    code: 'INVALID_ARGUMENTS',
    retryable: false,
    changedFiles: [],
    output: `INVALID_ARGUMENTS: ${path} was not changed. ${details}`,
  };
}

function findOccurrences(text: string, needle: string): number[] {
  const hits: number[] = [];
  let from = 0;
  while (hits.length <= MAX_CONFLICT_CANDIDATES) {
    const hit = text.indexOf(needle, from);
    if (hit < 0) break;
    hits.push(hit);
    from = hit + needle.length;
  }
  return hits;
}

function ambiguousConflict(
  path: string,
  label: string,
  text: string,
  needle: string,
  hits: readonly number[],
  buffer: Buffer,
  expectedHash: string,
): ToolOutcome {
  const capped = hits.length > MAX_CONFLICT_CANDIDATES;
  const details = `${label} 出现 ${capped ? '至少 ' : ''}${hits.length} 次；请选定目标范围。`;
  if (capped || buffer.length > MAX_PREVIEW_INPUT_CHARS || contentHash(buffer) !== expectedHash) {
    return conflict(path, details);
  }
  if (!Buffer.from(buffer.toString('utf8')).equals(buffer)) return conflict(path, details);
  const lines = text.split('\n');
  const matchLineCount = needle.split('\n').length - Number(needle.endsWith('\n'));
  const excerpts = hits.map((hit) => {
    const matchLine = text.slice(0, hit).split('\n').length;
    const start = Math.max(0, matchLine - 4);
    const end = Math.min(lines.length, matchLine - 1 + matchLineCount + 3);
    return `[edit_context path=${JSON.stringify(path)} hash=${expectedHash} lines=${start + 1}-${end} match=${matchLine}]\n${formatNumberedLines(lines, start, end)}`;
  });
  const evidence = excerpts.join('\n\n');
  if (evidence.length > MAX_CONFLICT_EVIDENCE_CHARS) return conflict(path, details);
  const next =
    label === 'old_string'
      ? "Use the candidate that matches the user's target. Copy its exact text or use the shown lines with its expected_hash."
      : `Use the matching candidate to expand ${label} into unique exact text. Resubmit the complete replacements array with the shown expected_hash.`;
  return conflict(path, details, { excerpts: evidence, next });
}

export const editFileTool: Tool = {
  name: 'edit_file',
  description: `The DEFAULT tool for changing an EXISTING file: transactional, surgical edits — use this instead of re-writing the whole file with write_file. Pick ONE of three modes per call:

**String replacement (default):** old_string must occur EXACTLY once. Copy it verbatim from fresh read_file output or a complete [edit_context ...] excerpt from grep. Always pass the excerpt's hash as expected_hash when using grep evidence. With read_file, the hash is optional; the tool still checks uniqueness and conflicts at commit. Ordinary search results, summaries and diffs are not exact edit evidence.

**Multiple replacements:** pass replacements: [{ old_string, new_string }, …] to apply MANY edits across the file in ONE atomic call. Each old_string must occur exactly once in the original file and the matches must not overlap; if ANY of them is missing, ambiguous, or overlapping, the whole call is rejected and nothing is written. Prefer this over write_file whenever you change several spots — it keeps each payload small and never touches unrelated content. Mutually exclusive with the single old_string and line-range modes.

**Line-range:** line_start/line_end (1-based, inclusive) instead of old_string — for large blocks, repeated patterns, or hard-to-reproduce text. expected_hash from a fresh read_file or [edit_context ...] header is REQUIRED. If stale, reread only the affected range and retry with the new hash.`,
  risk: 'confirm',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute file path.' },
      old_string: {
        type: 'string',
        description:
          'Single-replacement mode: the exact text to replace (must occur once). Mutually exclusive with replacements[] and line_start/line_end.',
      },
      new_string: {
        type: 'string',
        description: 'Single-replacement / line-range mode: the replacement text.',
      },
      replacements: {
        type: 'array',
        minItems: 1,
        description:
          'Multi-replacement mode: many edits applied ATOMICALLY in one call. Each old_string must occur exactly once in the current file and matches must not overlap; if any item is missing/ambiguous/overlapping the whole call is rejected and nothing is written. Mutually exclusive with old_string and line_start/line_end.',
        items: {
          type: 'object',
          properties: {
            old_string: { type: 'string', description: 'Exact text to replace (must occur once).' },
            new_string: { type: 'string', description: 'Its replacement.' },
          },
          required: ['old_string', 'new_string'],
        },
      },
      line_start: {
        type: 'integer',
        description: 'Line-range mode: start line (1-based, inclusive). Mutually exclusive with old_string.',
      },
      line_end: {
        type: 'integer',
        description: 'Line-range mode: end line (1-based, inclusive). Mutually exclusive with old_string.',
      },
      expected_hash: {
        type: 'string',
        description:
          'Latest sha256:<64 hex> from read_file or [edit_context ...]. Always pass it with grep edit evidence or line-range edits.',
      },
    },
    // path 常驻必填;编辑内容用 anyOf 表达「三种模式至少满足一种」。
    //
    // 早期只在 execute 内校验,理由是「AJV 只能静态必填,模式专属字段无法表达」。后果是
    // 空调用(只传 path + expected_hash)能通过 schema,全靠 description 劝说;弱模型不看
    // 描述,真实会话里连续多步重发同一份空参数。anyOf 让校验层直接拒绝,配合
    // validation.ts 的分支提示列出三种模式,dashscope/OpenAI 兼容后端实测接受该关键字。
    // 三种模式仍互斥,由 execute 拦 modeCount > 1。
    required: ['path'],
    anyOf: [
      { required: ['old_string', 'new_string'] },
      { required: ['replacements'] },
      { required: ['line_start', 'line_end', 'new_string'] },
    ],
  },
  /**
   * 各模型对同一个概念的命名习惯不同,这些差异都是无损映射:
   * - Anthropic text-editor 风格:file_path / old_str / new_str
   * - 驼峰:filePath / oldString / newString / lineStart / lineEnd / expectedHash
   * - 多段替换换个名字:edits,项内用 old / new
   * 只补空缺、不覆盖已有值,也不放宽互斥与必填——改名不等于放宽规则。
   */
  normalizeArguments(args) {
    const fill = (canonical: string, aliases: readonly string[]): void => {
      if (args[canonical] !== undefined) return;
      for (const alias of aliases) {
        if (args[alias] === undefined) continue;
        args[canonical] = args[alias];
        delete args[alias];
        return;
      }
    };
    fill('path', ['file_path', 'filePath', 'filepath', 'file']);
    fill('old_string', ['old_str', 'oldString']);
    fill('new_string', ['new_str', 'newString']);
    fill('line_start', ['lineStart']);
    fill('line_end', ['lineEnd']);
    fill('expected_hash', ['expectedHash', 'hash']);
    fill('replacements', ['edits']);
    const items = args.replacements;
    if (Array.isArray(items)) {
      for (const item of items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        if (entry.old_string === undefined && entry.old !== undefined) {
          entry.old_string = entry.old;
          delete entry.old;
        }
        if (entry.new_string === undefined && entry.new !== undefined) {
          entry.new_string = entry.new;
          delete entry.new;
        }
      }
    }
  },
  async execute(args, ctx) {
    const file = String(args.path);
    const hasOldString = args.old_string !== undefined;
    const hasLineStart = args.line_start !== undefined;
    const hasLineEnd = args.line_end !== undefined;
    const hasReplacements = args.replacements !== undefined;
    const hasLineRange = hasLineStart || hasLineEnd;

    // 三模式互斥:old_string(single)/ replacements[](multi)/ line_start+line_end(line),一次恰好一种。
    const modeCount = (hasOldString ? 1 : 0) + (hasReplacements ? 1 : 0) + (hasLineRange ? 1 : 0);
    if (modeCount > 1) {
      return conflict(file, 'old_string、replacements[]、line_start/line_end 三种模式互斥,一次只能用一种。');
    }
    if (hasLineStart !== hasLineEnd) {
      return conflict(file, '行号模式必须同时提供 line_start 和 line_end。');
    }
    let mode: 'single' | 'multi' | 'line';
    if (hasOldString) mode = 'single';
    else if (hasReplacements) mode = 'multi';
    else if (hasLineStart && hasLineEnd) mode = 'line';
    else {
      // 只传 path(和 hash)是最常见的空编辑:模型想改但没把改法带进参数。
      // 这不是文件内容冲突,重读同一个文件也不会让它变对——必须说清缺的是编辑内容本身。
      return invalidArguments(
        file,
        '没有提供任何编辑内容,本次调用什么也没做。edit_file 必须带三种模式之一:' +
          'old_string + new_string(单段替换)、replacements[]({old_string,new_string} 数组,一次多段)、' +
          '或 line_start + line_end + new_string(按行替换)。' +
          '只传 path 和 expected_hash 不构成编辑;重复提交同一组参数一定再次失败,请先把要改的原文与改写文本写进参数。',
      );
    }
    if ((mode === 'single' || mode === 'line') && typeof args.new_string !== 'string') {
      return conflict(file, '必须提供字符串 new_string(要删除该段时传空串 "")。');
    }

    const toLf = (s: string): string => s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    // multi:数组形状校验(schema 已守,这里给富指导并归一化 CRLF)。
    const multiEdits: Array<{ old: string; next: string }> = [];
    if (mode === 'multi') {
      const arr = args.replacements;
      if (!Array.isArray(arr) || arr.length === 0) {
        return conflict(file, 'replacements 必须是至少含 1 个 {old_string,new_string} 的数组。');
      }
      for (let i = 0; i < arr.length; i++) {
        const item = arr[i] as unknown;
        if (
          !item ||
          typeof item !== 'object' ||
          typeof (item as Record<string, unknown>).old_string !== 'string' ||
          typeof (item as Record<string, unknown>).new_string !== 'string'
        ) {
          return conflict(file, `replacements[${i}] 必须是含字符串字段 old_string/new_string 的对象。`);
        }
        const rec = item as { old_string: string; new_string: string };
        if (!rec.old_string) return conflict(file, `replacements[${i}].old_string 不能为空。`);
        multiEdits.push({ old: toLf(rec.old_string), next: toLf(rec.new_string) });
      }
    }

    // expected_hash:缺省/null/空串都视为「未提供」。提供了就必须格式正确并严格校验。
    const rawHash = args.expected_hash;
    const hashProvided = rawHash !== undefined && rawHash !== null && String(rawHash).trim() !== '';
    let expectedHash = hashProvided ? normalizeContentHash(String(rawHash)) : null;
    if (hashProvided && !expectedHash) return conflict(file, 'expected_hash 必须是 sha256:<64 hex>。');
    if (mode === 'line' && !expectedHash) {
      return conflict(file, '行号模式必须提供 expected_hash(行号会随文件变化漂移,需要内容版本锚点)。');
    }

    // 以 Buffer 读取并按 Buffer 算 hash,与 ChangeSet 内部口径一致(非法 UTF-8 时字符串 hash 会对不上)。
    const buffer = await readFile(jailResolve(file));
    if (isProbablyBinary(buffer.subarray(0, SNIFF_BYTES))) {
      return conflict(file, '是二进制文件,不能按文本编辑(utf8 往返会损毁原有字节)。');
    }
    // 未提供 hash:用刚读到的内容算。读与提交之间的窗口由 ChangeSet 的 dry-run + 提交前复核兜底,
    // 期间文件被改会报 CHANGE_CONFLICT(fail-loud),不会静默覆盖。
    if (!expectedHash) expectedHash = contentHash(buffer);

    const data = buffer.toString('utf8');
    const normalized = toLf(data);

    let updated: string;

    if (mode === 'single') {
      // String replacement mode
      const newNormalized = toLf(String(args.new_string));
      const oldNormalized = toLf(String(args.old_string));
      if (!oldNormalized) return conflict(file, 'old_string 不能为空。');
      const hits = findOccurrences(normalized, oldNormalized);
      if (hits.length === 0) {
        return conflict(file, 'old_string 未找到；请重新 read_file 并复制最新内容。');
      }
      if (hits.length > 1) {
        return ambiguousConflict(file, 'old_string', normalized, oldNormalized, hits, buffer, expectedHash);
      }
      updated = normalized.replace(oldNormalized, () => newNormalized);
    } else if (mode === 'multi') {
      // Multiple replacements mode:所有 old_string 先在「原始文件」上一次性定位,
      // 各自必须唯一命中、区间互不重叠;任何一项不满足整体拒绝、一条都不改(原子)。
      const located: Array<{ start: number; end: number; next: string }> = [];
      for (let i = 0; i < multiEdits.length; i++) {
        const edit = multiEdits[i];
        const hits = findOccurrences(normalized, edit.old);
        if (hits.length === 0) {
          return conflict(file, `replacements[${i}].old_string 未找到;请重新 read_file 并复制最新内容。`);
        }
        if (hits.length > 1) {
          return ambiguousConflict(
            file,
            `replacements[${i}].old_string`,
            normalized,
            edit.old,
            hits,
            buffer,
            expectedHash,
          );
        }
        located.push({ start: hits[0], end: hits[0] + edit.old.length, next: edit.next });
      }
      located.sort((a, b) => a.start - b.start || a.end - b.end);
      for (let i = 1; i < located.length; i++) {
        if (located[i].start < located[i - 1].end) {
          return conflict(file, 'replacements[] 的命中区间互相重叠;请拆分或合并这些编辑后重试(本次未写入)。');
        }
      }
      // 定位全部通过后才应用:从后向前按区间替换,偏移不会因前序改动而失效。
      updated = normalized;
      for (let i = located.length - 1; i >= 0; i--) {
        updated = updated.slice(0, located[i].start) + located[i].next + updated.slice(located[i].end);
      }
    } else {
      // Line-range mode
      const newNormalized = toLf(String(args.new_string));
      const lineStart = Number(args.line_start);
      const lineEnd = Number(args.line_end);

      if (!Number.isInteger(lineStart) || !Number.isInteger(lineEnd)) {
        return conflict(file, 'line_start 和 line_end 必须是整数。');
      }
      if (lineStart < 1 || lineEnd < lineStart) {
        return conflict(
          file,
          `无效的 line range: line_start=${lineStart}, line_end=${lineEnd}。要求 line_start >= 1 且 line_end >= line_start。`,
        );
      }

      const lines = normalized.split('\n');
      if (lineEnd > lines.length) {
        return conflict(file, `line_end=${lineEnd} 超出文件范围 (共 ${lines.length} 行)。`);
      }

      // 替换指定行范围（1-based 转 0-based）
      const startIndex = lineStart - 1;
      const endIndex = lineEnd - 1;
      const newLines = newNormalized.split('\n');

      // 替换 lines[startIndex..endIndex] 为 newLines
      lines.splice(startIndex, endIndex - startIndex + 1, ...newLines);
      updated = lines.join('\n');
    }

    const replacement = data.includes('\r\n') ? updated.replace(/\n/g, '\r\n') : updated;
    const result = await commitChangeSet(
      createChangeSet([
        {
          path: file,
          operation: 'update',
          expectedHash,
          replacement,
        },
      ]),
      ctx?.signal,
    );
    if (result.status === 'conflict') {
      const item = result.conflicts[0];
      return conflict(
        file,
        `expected=${item?.expectedHash ?? 'missing'}, actual=${item?.actualHash ?? 'missing'}。请重新读取后再编辑。`,
      );
    }
    if (result.status === 'failed') {
      return {
        status: 'error',
        code: 'EXECUTION_ERROR',
        retryable: false,
        changedFiles: [],
        output: `错误:ChangeSet 提交失败并已执行恢复: ${result.error}`,
      };
    }
    const summary = summarizeChangeSet(result.changeSet);
    const committed = result.changeSet.prepared[0];
    const literal = mode === 'single' ? String(args.old_string) : '';
    const literalStart = literal ? data.indexOf(literal) : -1;
    // CRLF 归一化、非 UTF-8 和重叠命中可能改变替换范围，只有实际事务满足才提供证明。
    const exactTextReplacement =
      literalStart >= 0 &&
      result.changedFiles.length === 1 &&
      data.length + replacement.length <= MAX_PREVIEW_INPUT_CHARS &&
      committed.before?.equals(buffer) &&
      Buffer.from(data).equals(buffer) &&
      data.indexOf(literal, literalStart + 1) < 0 &&
      data.replace(literal, () => String(args.new_string)) === replacement;
    let preview = '';
    if (result.changedFiles.length > 0 && data.length + replacement.length <= MAX_PREVIEW_INPUT_CHARS) {
      const diff = unifiedFileDiff(basename(file), data, replacement, 1);
      if (diff && diff.length <= MAX_PREVIEW_CHARS) preview = `\n${diff}`;
    }
    return {
      status: 'success',
      code: 'OK',
      retryable: false,
      changedFiles: result.changedFiles,
      changeSet: summary,
      ...(exactTextReplacement ? { exactTextReplacement: true as const } : {}),
      output:
        result.changedFiles.length === 0
          ? `文件 ${file} 内容未变化 (ChangeSet ${summary.id})。`
          : `已事务化编辑 ${file} (ChangeSet ${summary.id}, sha256=${summary.changes[0]?.afterHash})。${preview}`,
    };
  },
};
