/**
 * 定时任务的 Cron 纯逻辑：解析、匹配、下次运行时间。
 *
 * 放在独立模块、不 import 任何 node:* 或 Electron：renderer 直接在浏览器里算
 * 「下次运行」，主进程算是否该触发，两边共用同一份实现，不会出现「界面说 9:00、实际 8:00」。
 * 与核心层 src/schedule/cron.ts 同语义（五段式），但这里是桌面包自己的副本 ——
 * Electron boundary 不允许跨包 import 核心源码。
 */

export interface CronField {
  values: Set<number>;
  /** 原样保留的字段文本，用于描述与回显。 */
  raw: string;
}

export interface ParsedCron {
  minute: CronField;
  hour: CronField;
  dayOfMonth: CronField;
  month: CronField;
  dayOfWeek: CronField;
}

const RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
];

const NAMES = ['minute', 'hour', 'dayOfMonth', 'month', 'dayOfWeek'] as const;

/** 解析五段式 cron；任何字段非法都抛错，消息带字段名方便界面定位。 */
export function parseCron(expression: string): ParsedCron {
  const raw = expression.trim().split(/\s+/);
  if (raw.length !== 5) throw new Error('cron 需要 5 段：分 时 日 月 周');
  const parsed = {} as ParsedCron;
  raw.forEach((field, index) => {
    const [min, max] = RANGES[index]!;
    const values = new Set<number>();
    for (const part of field.split(',')) {
      if (!part) throw new Error(`${NAMES[index]} 段为空`);
      const [body, stepText, ...rest] = part.split('/');
      if (rest.length) throw new Error(`${NAMES[index]} 段格式错误：${part}`);
      const step = stepText === undefined ? 1 : Number(stepText);
      if (!Number.isInteger(step) || step < 1) throw new Error(`${NAMES[index]} 步长非法：${part}`);
      let lo: number;
      let hi: number;
      if (body === '*') {
        lo = min;
        hi = max;
      } else if (body!.includes('-')) {
        const [from, to, ...extra] = body!.split('-');
        if (extra.length) throw new Error(`${NAMES[index]} 区间格式错误：${part}`);
        lo = Number(from);
        hi = Number(to);
      } else {
        lo = Number(body);
        hi = lo;
      }
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
        throw new Error(`${NAMES[index]} 超出范围 ${min}-${max}：${part}`);
      }
      for (let value = lo; value <= hi; value += step) values.add(value);
    }
    if (!values.size) throw new Error(`${NAMES[index]} 段没有有效取值：${field}`);
    parsed[NAMES[index]] = { values, raw: field };
  });
  return parsed;
}

/** 该时刻是否命中 cron。非法表达式返回 false，让 tick 跳过而不是整轮崩掉。 */
export function cronMatches(expression: string, date = new Date()): boolean {
  let parsed: ParsedCron;
  try {
    parsed = parseCron(expression);
  } catch {
    return false;
  }
  const actual = [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
  return NAMES.every((name, index) => parsed[name].values.has(actual[index]!));
}

/**
 * 从 from 之后（不含 from 那一分钟）开始，逐分钟找下一次命中。
 * 上限 366 天：够覆盖「每年一次」之外的绝大多数写法；找不到返回 null（如 2 月 30 日）。
 */
export function nextRunAt(expression: string, from = new Date()): Date | null {
  let parsed: ParsedCron;
  try {
    parsed = parseCron(expression);
  } catch {
    return null;
  }
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const limit = 366 * 24 * 60;
  for (let i = 0; i < limit; i += 1) {
    if (
      parsed.minute.values.has(cursor.getMinutes())
      && parsed.hour.values.has(cursor.getHours())
      && parsed.month.values.has(cursor.getMonth() + 1)
      && parsed.dayOfMonth.values.has(cursor.getDate())
      && parsed.dayOfWeek.values.has(cursor.getDay())
    ) {
      return new Date(cursor.getTime());
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}

export type ScheduleFrequency = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'custom';

export interface ScheduleTiming {
  frequency: ScheduleFrequency;
  /** 24 小时制，0-23。hourly 忽略。 */
  hour: number;
  minute: number;
  /** weekly 用；0=周日。 */
  weekdays: number[];
  /** monthly 用；1-31。 */
  dayOfMonth: number;
  /** custom 用：完整五段表达式。 */
  cron: string;
}

/** 由结构化时间生成 cron 表达式。weekly 多选按逗号展开，周日用 0。 */
export function cronFromTiming(timing: ScheduleTiming): string {
  const minute = clampInt(timing.minute, 0, 59, 0);
  const hour = clampInt(timing.hour, 0, 23, 9);
  switch (timing.frequency) {
    case 'hourly':
      return `${minute} * * * *`;
    case 'daily':
      return `${minute} ${hour} * * *`;
    case 'weekdays':
      return `${minute} ${hour} * * 1-5`;
    case 'weekly': {
      const days = [...new Set(timing.weekdays.filter((day) => day >= 0 && day <= 6))].sort((a, b) => a - b);
      if (!days.length) throw new Error('每周至少选一天');
      return `${minute} ${hour} * * ${days.join(',')}`;
    }
    case 'monthly':
      return `${minute} ${hour} ${clampInt(timing.dayOfMonth, 1, 31, 1)} * *`;
    case 'custom':
      parseCron(timing.cron);
      return timing.cron.trim();
    default:
      throw new Error(`未知频率：${String(timing.frequency)}`);
  }
}

/** cron → 结构化时间，用于编辑已有任务时回填表单。认不出的写法退回 custom。 */
export function timingFromCron(expression: string): ScheduleTiming {
  const base: ScheduleTiming = { frequency: 'custom', hour: 9, minute: 0, weekdays: [1], dayOfMonth: 1, cron: expression.trim() };
  let parsed: ParsedCron;
  try {
    parsed = parseCron(expression);
  } catch {
    return base;
  }
  const single = (field: CronField): number | null => (field.values.size === 1 ? [...field.values][0]! : null);
  const minute = single(parsed.minute);
  const hour = single(parsed.hour);
  if (minute === null) return base;
  // 分固定、时任意 = 每小时
  if (hour === null && parsed.hour.values.size >= 24) {
    const restAll = parsed.dayOfMonth.raw === '*' && parsed.month.raw === '*' && parsed.dayOfWeek.raw === '*';
    return restAll ? { ...base, frequency: 'hourly', minute } : base;
  }
  if (hour === null) return base;
  const dayOfMonthAny = parsed.dayOfMonth.raw === '*';
  const monthAny = parsed.month.raw === '*';
  const dowAny = parsed.dayOfWeek.raw === '*';
  if (!monthAny) return base;
  if (dayOfMonthAny && dowAny) return { ...base, frequency: 'daily', hour, minute };
  if (dayOfMonthAny && parsed.dayOfWeek.raw === '1-5') return { ...base, frequency: 'weekdays', hour, minute };
  if (dayOfMonthAny) {
    const weekdays = [...parsed.dayOfWeek.values].sort((a, b) => a - b);
    // 「*」之外但含全部 7 天等价于每天
    if (weekdays.length === 7) return { ...base, frequency: 'daily', hour, minute };
    return { ...base, frequency: 'weekly', hour, minute, weekdays };
  }
  if (dowAny && monthAny && parsed.dayOfMonth.values.size === 1) {
    return { ...base, frequency: 'monthly', hour, minute, dayOfMonth: [...parsed.dayOfMonth.values][0]! };
  }
  return base;
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** 人类可读的时间描述，如「每天 09:00」「每周一、三 18:30」。 */
export function describeTiming(timing: ScheduleTiming): string {
  const minute = String(clampInt(timing.minute, 0, 59, 0)).padStart(2, '0');
  const hour = String(clampInt(timing.hour, 0, 23, 9)).padStart(2, '0');
  const at = `${hour}:${minute}`;
  switch (timing.frequency) {
    case 'hourly':
      return `每小时第 ${clampInt(timing.minute, 0, 59, 0)} 分`;
    case 'daily':
      return `每天 ${at}`;
    case 'weekdays':
      return `工作日 ${at}`;
    case 'weekly': {
      const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      const days = [...new Set(timing.weekdays)].sort((a, b) => a - b).map((day) => names[day] ?? '');
      return days.length ? `每${days.join('、')} ${at}` : `每周 ${at}`;
    }
    case 'monthly':
      return `每月 ${clampInt(timing.dayOfMonth, 1, 31, 1)} 日 ${at}`;
    case 'custom':
      return `自定义 ${timing.cron}`;
    default:
      return at;
  }
}