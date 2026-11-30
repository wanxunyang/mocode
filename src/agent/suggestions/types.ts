// suggestions 子系统的结构化 outcome 视图。
//
// 刻意不 import `ToolOutcome` 全量类型:本模块只关心「成没成 + 失败码」两个字段,
// 用结构性最小类型可以避免让建议引擎反向依赖 tools/registry 的类型图。

export interface OutcomeLike {
  status: string;
  code?: string;
}
