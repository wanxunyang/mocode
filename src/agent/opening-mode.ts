/**
 * 开场模式。单独成文件是为了让 opening.ts 与 model-turn.ts 都能引用而不互相依赖
 * （model-turn 要用 buildOpeningSection，opening 又需要这个类型）。
 *
 *   initial  —— 一个用户轮的第一步（step 0），说「我要先做什么」。
 *   steering —— 运行中收到一批引导之后的下一步，说「这条补充被接住了、影响哪一点」。
 */
export type OpeningMode = 'initial' | 'steering';
