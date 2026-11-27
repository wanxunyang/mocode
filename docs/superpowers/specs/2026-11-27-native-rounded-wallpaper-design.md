# 原生圆角与应用内壁纸设计

## 意图
恢复 Windows 主窗口的原生圆角与系统阴影，同时保留 work-app 的应用内壁纸和半透明面板效果。

## 目标
- BrowserWindow 使用原生不透明窗口表面，并保留 `thickFrame: true`。
- 壁纸继续由渲染层铺在应用内容底部，侧栏、工作区和既有透明面板继续透出壁纸。
- 不再依赖透明 BrowserWindow 与 body 的整窗 CSS 裁切来模拟窗口四角。
- 最大化、全屏和非 Windows 平台保持正确的矩形内容显示。

## 非目标
- 不改变壁纸选择、存储、模糊、明暗和透明度设置。
- 不改变工作区内部的圆角、卡片样式或布局尺寸。
- 不重新引入 Win32/Koffi 窗口裁切回调。

## 方案
- 透明窗口 + CSS 自绘圆角：可保留壁纸，但不能稳定同时获得原生圆角和系统阴影，放弃。
- Win32 自定义裁切：控制力强，但会增加多显示器、拖拽和阴影风险，放弃。
- **原生窗口表面 + 应用内容层壁纸：采用。** 保留 `thickFrame: true`，取消 Windows `transparent: true`，让 BrowserWindow 负责外层圆角和阴影；渲染层继续负责壁纸与半透明内容面板。

## 实现设计
- `packages/work-app/src/main.ts`：Windows 窗口改为不透明背景；删除按最大化状态切换透明背景的逻辑，主题变化时统一同步原生背景色。
- `packages/work-app/src/renderer/style.css`：删除透明窗口专用的整窗 `data-window-frame` 圆角裁切规则；保留内部布局圆角和壁纸规则。
- `index.html`、`renderer.ts`、`preload.ts`：移除不再影响窗口外壳的窗口状态 CSS 通道及过时注释；保留 IPC 兼容时需以最小改动为准。
- 回归检查：验证 typecheck，并检查原生窗口参数、壁纸层和半透明名单仍存在。
