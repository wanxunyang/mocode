// Only explicit Guide changes invalidate in-flight actions.
let generation = 0;
let guide = false;
export const isComputerGuide = (): boolean => guide;
export const guideMessage =
  'Guide mode: observe only. Explain one step for the user to perform, wait for their reply, then inspect or screenshot again before continuing. Do not operate the desktop or use other tools to bypass Guide.';
export function setComputerGuide(enabled: boolean): void {
  if (guide !== enabled) generation++;
  guide = enabled;
}
export const computerEpoch = (): number => generation;
export const guideChangedMessage = 'Guide mode changed. Check the current state before continuing.';
