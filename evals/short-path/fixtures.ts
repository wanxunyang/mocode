import { hintedTasks } from './fixtures-hinted.js';
import { l6TasksA } from './fixtures-l6a.js';
import { l6TasksB } from './fixtures-l6b.js';
import { l7TasksA } from './fixtures-l7a.js';
import { l7TasksB } from './fixtures-l7b.js';
import { l7TasksC } from './fixtures-l7c.js';
import { l8TasksA } from './fixtures-l8a.js';
import { l8TasksB } from './fixtures-l8b.js';
import { l8TasksC } from './fixtures-l8c.js';
import { l9TasksA } from './fixtures-l9a.js';
import { l9TasksB } from './fixtures-l9b.js';
import { l9TasksC } from './fixtures-l9c.js';
import { l10TasksA } from './fixtures-l10a.js';
import { l10TasksB } from './fixtures-l10b.js';
import { l10TasksC } from './fixtures-l10c.js';
import { microTasks } from './fixtures-micro.js';
import { repoTasks } from './fixtures-repo.js';
import { warmTasks } from './fixtures-warm.js';
import { locateTasks } from './fixtures-locate.js';
import type { ShortPathScenario, ShortPathTask } from './types.js';

export const shortPathTasks: ShortPathTask[] = [
  ...microTasks,
  ...hintedTasks,
  ...warmTasks,
  ...repoTasks,
  ...l6TasksA,
  ...l6TasksB,
  ...l7TasksA,
  ...l7TasksB,
  ...l7TasksC,
  ...l8TasksA,
  ...l8TasksB,
  ...l8TasksC,
  ...l9TasksA,
  ...l9TasksB,
  ...l9TasksC,
  ...l10TasksA,
  ...l10TasksB,
  ...l10TasksC,
];

export const SHORT_PATH_GROUPS = ['micro', 'hinted', 'warm', 'repo', 'l6', 'l7', 'l8', 'l9', 'l10', 'locate'] as const;
export type ShortPathGroup = (typeof SHORT_PATH_GROUPS)[number];

export function groupTasks(group: ShortPathGroup): ShortPathTask[] {
  switch (group) {
    case 'micro':
      return microTasks;
    case 'hinted':
      return hintedTasks;
    case 'warm':
      return warmTasks;
    case 'repo':
      return repoTasks;
    case 'l6':
      return [...l6TasksA, ...l6TasksB];
    case 'l7':
      return [...l7TasksA, ...l7TasksB, ...l7TasksC];
    case 'l8':
      return [...l8TasksA, ...l8TasksB, ...l8TasksC];
    case 'l9':
      return [...l9TasksA, ...l9TasksB, ...l9TasksC];
    case 'l10':
      return [...l10TasksA, ...l10TasksB, ...l10TasksC];
    case 'locate':
      return locateTasks;
  }
}

/** 一次运行只允许一个场景:系统提示(AGENTS.md 注入)随场景不同,promptHash 无法代表混合集合。 */
export function selectionScenario(tasks: readonly ShortPathTask[]): ShortPathScenario {
  const scenarios = new Set(tasks.map((task) => task.scenario));
  if (scenarios.size !== 1) {
    throw new Error(
      `Short-path eval selection mixes scenarios (${[...scenarios].join(', ')}); run one scenario at a time.`,
    );
  }
  return [...scenarios][0];
}

/** 按复杂度等级选题(L1-L10 已覆盖;--level 入口)。level 与 scenario 一一映射,天然满足单场景强制。 */
export function selectByLevel(level: number): ShortPathTask[] {
  const selected = shortPathTasks.filter((task) => task.level === level);
  if (selected.length === 0) {
    throw new Error(`No short-path tasks at level ${level}; covered levels are 1-10.`);
  }
  return selected;
}

export function selectShortPathTasks(selection: string): ShortPathTask[] {
  if ((SHORT_PATH_GROUPS as readonly string[]).includes(selection)) return groupTasks(selection as ShortPathGroup);
  const ids = selection
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const selected = ids.map((id) => {
    const task = [...shortPathTasks, ...locateTasks].find((candidate) => candidate.id === id);
    if (!task) throw new Error(`Unknown short-path task id: ${id}`);
    return task;
  });
  if (selected.length === 0) throw new Error('No short-path tasks selected');
  return selected;
}
