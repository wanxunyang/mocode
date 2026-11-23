/**
 * 文件树的「工具文件」判定与排序优先级 —— 一个**无依赖叶子模块**。
 *
 * 放在这里而不是 git.js / renderer.ts 里各写一份，是因为这条规则同时被三处使用：
 * 主进程的 git 清单（git.js）、非 git 工作区的磁盘遍历（main.js）、渲染层的目录树
 * （renderer.js，跑在浏览器环境，不能 import 任何 node 内置模块）。共享一份才不会
 * 出现「后端沉底、前端又按字母序排回去」这种互相抵消。
 *
 * 规则本身来自 Unix 隐藏约定：`.` 开头的条目装的是工具自己的状态（`.venv`、`.idea`、
 * `.env`、`.github`…），不是项目内容。所以它们**只降优先级、不隐藏** —— 预算够就照常
 * 显示，预算不够时它们是第一批让位的。`node_modules` / `__pycache__` 这类不带点的噪音
 * 目录靠名字识别，走 TREE_SKIP_DIRECTORIES 硬排除，不在本规则范围内。
 */

/** 路径里是否有以 `.` 开头的段 —— `.env`、`src/.eslintrc`、`.github/workflows` 都算。 */
export function isToolPath(relative: string): boolean {
  return relative.split('/').some((segment) => segment.length > 1 && segment.startsWith('.'));
}

/**
 * 文件清单排序键：**非工具路径在前，工具路径沉底**，同类再按名字。
 *
 * `limit` 是硬上限，顺序就是「资源不够时先牺牲谁」：非 `.xxx` 路径足够多时，`.xxx` 一条
 * 都不进列表；有余量才补在后面。渲染层也用同一个键，保证面板里看到的就是这个优先级。
 */
export function compareProjectFilePaths(left: string, right: string): number {
  const byKind = Number(isToolPath(left)) - Number(isToolPath(right));
  return byKind !== 0 ? byKind : left.localeCompare(right);
}