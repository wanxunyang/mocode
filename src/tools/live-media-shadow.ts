// 只保存一次命中所需的证据，不保存可回放的工具参数、按键或坐标。
export type MediaVerb = 'next' | 'previous';
export interface MediaEvidence {
  page: object;
  documentId: number;
  player: string;
  control: string;
  verb: MediaVerb;
  item: string;
  index: number;
}

export function mediaVerb(text: string): MediaVerb | undefined {
  const exact = text
    .trim()
    .replace(/[。！!.]+$/u, '')
    .trim();
  if (/^下一(?:个|条|首|曲)$/u.test(exact)) return 'next';
  if (/^上一(?:个|条|首|曲)$/u.test(exact)) return 'previous';
  return undefined;
}

function sameTarget(a: MediaEvidence, b: MediaEvidence): boolean {
  return (
    a.page === b.page &&
    a.documentId === b.documentId &&
    a.player === b.player &&
    a.control === b.control &&
    a.verb === b.verb
  );
}

/** 每个 Host 一份；下一轮领取即失效。绝不以页面自报的 DOM 证据直接授权动作。 */
export class MediaShadow {
  private candidate?: { task: string; session: string; expires: number; evidence: MediaEvidence };
  begin(task: string, session: string, text: string, now = performance.now()) {
    const prior = this.candidate;
    this.candidate = undefined;
    const verb = mediaVerb(text);
    const expected =
      prior && prior.task === task && prior.session === session && prior.expires > now && prior.evidence.verb === verb
        ? prior
        : undefined;
    let current = true;
    return {
      invalidate: () => {
        current = false;
        this.candidate = undefined;
      },
      observe: (before?: MediaEvidence, after?: MediaEvidence, at = performance.now()) => {
        this.candidate = undefined;
        if (
          !current ||
          !before ||
          !after ||
          !sameTarget(before, after) ||
          before.item === after.item ||
          after.index - before.index !== (before.verb === 'next' ? 1 : -1)
        )
          return false;
        this.candidate = { task, session, expires: at + 5000, evidence: after };
        const hit =
          !!expected &&
          expected.expires > at &&
          sameTarget(before, expected.evidence) &&
          before.item === expected.evidence.item &&
          before.index === expected.evidence.index;
        current = false;
        return hit;
      },
    };
  }
}
