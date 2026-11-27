# work-app 定时任务设计

## 目标

在 work-app 侧边栏增加「定时任务」入口，用户可以创建、编辑、启停、删除和立即执行定时任务。每次执行保留 work-app 可查看的运行记录，并在执行完成或失败后复用现有邮件配置发送结果通知；不发送开始通知。

## 范围

### 目标

- 支持绑定工作空间的定时任务。
- 支持标准 5 段 cron 表达式，并在界面提供常用的每日/每周输入方式。
- 支持启用、暂停、编辑、删除和立即运行。
- 每次触发生成独立运行记录，不复用上一次执行会话。
- work-app 关闭时仍可由现有 scheduler daemon 执行。
- 执行成功和失败都发送结果邮件；邮件未配置或发送失败不影响任务执行和记录落盘。
- 记录任务名称、工作空间、prompt、触发时间、job id、状态、结束时间、摘要和错误信息。

### 非目标

- 本版本不发送任务开始邮件。
- 不做 webhook 配置界面。
- 不做任务依赖、复杂重试策略或系统托盘常驻界面。
- 不把定时任务混入普通任务列表；每次执行的结果可从定时任务运行记录进入对应任务/job。

## 当前代码约束

- 核心层已有 `src/schedule/store.ts`、`src/schedule/cron.ts`、`src/schedule/daemon.ts`。
- 核心层已有 `src/jobs/store.ts`、`src/jobs/runner.ts`，后台 job 会落盘状态和日志。
- 核心层已有 `src/mail/index.ts`，负责 SMTP 配置和邮件发送；需要抽出可复用的结果邮件发送接口，不能让 work-app renderer 直接访问 SMTP。
- work-app 主进程拥有 Electron IPC、任务状态和窗口生命周期；renderer 只能通过 preload IPC 调用。
- 定时任务数据和运行记录应使用原子文件写入，避免主进程或 daemon 重启后出现半截 JSON。

## 方案对比

### 方案 A：work-app 主进程自己调度

由 Electron 主进程维护 timer，到期后调用现有 Agent Host。优点是任务状态接入简单；缺点是应用关闭后失效，需要重复实现 daemon、恢复和跨平台后台运行。放弃。

### 方案 B：复用核心 scheduler daemon 和后台 job（采用）

work-app 管理页通过主进程 IPC 写入核心 schedule 配置，由现有 daemon 触发后台 job。job 完成后写入结果，发送结果邮件；work-app 通过 IPC 读取 schedule、job 和运行记录并展示。该方案复用已有 cron、daemon、job 和 SMTP 能力，且应用关闭后仍可执行。

### 方案 C：抽出新的共享 scheduler workspace 包

边界最干净，但会扩大 workspace、打包闭包和 Electron 边界改造范围。本版本不做架构迁移。

## 数据模型

### ScheduleRecord 扩展

在现有 schedule 记录上增加 work-app 所需的可选元数据：

- `projectId?: string`：work-app 工作空间 id。
- `projectRoot?: string`：执行时使用的工作空间绝对路径，避免项目 id 在 app 重启或注册表变化后无法解析。
- `notifyEmail?: boolean`：是否发送结果邮件，默认开启但仅在邮件配置完整时实际发送。
- `lastRunAt?: string`：现有字段继续保留。

prompt 仍是实际交给后台 job 的指令，cron 仍是标准 5 段表达式，enabled 仍控制是否触发。

### ScheduleRunRecord

新增按 schedule 归档的运行记录：

- `id: string`
- `scheduleId: string`
- `jobId: string`
- `status: 'running' | 'succeeded' | 'failed' | 'killed'`
- `startedAt: string`
- `finishedAt?: string`
- `summary?: string`
- `error?: string`
- `notification?: 'sent' | 'skipped' | 'failed'`

运行记录保存到与 schedule 同一工作区的 `.mocode/schedules/runs/<id>.json`，由主进程/daemon 以原子方式写入。job 的日志仍由现有 jobs store 管理，UI 通过 job id 查看日志尾部。

## 执行流程

```text
work-app renderer
  │ IPC
  ▼
work-app main
  │ create/update schedule + metadata
  ▼
.mocode/schedules/<id>.json
  │
  ▼
scheduler daemon tick
  │ launchBackgroundJob
  ▼
job runner
  │ runHeadless
  ├─ update job succeeded/failed
  ├─ update schedule run record
  └─ send result email, best effort
```

立即运行不绕过 daemon 的 job 记录：主进程调用统一的后台 job launcher，并创建对应 `ScheduleRunRecord`，保证手动运行和 cron 运行使用同一条结果链。

结果摘要优先取 job 日志尾部的有限长度，失败时同时记录 exit code 和错误尾部。邮件正文必须包含任务名、状态、时间、工作空间、job id、摘要/错误和“不发送开始通知”的既定行为不需要额外文案。

## work-app 界面

侧边栏主导航增加：

```text
◷ 定时任务
```

点击后复用现有扩展整页视图的页面槽位，但使用独立的 schedule renderer，不和 Skill/MCP 数据混用。

页面包含：

- 任务列表：状态、名称、cron 人类可读描述、工作空间、下次运行时间、最近结果。
- 新建/编辑表单：名称、工作空间、prompt、常用频率/cron、邮件通知开关。
- 行操作：立即运行、启用/暂停、编辑、删除。
- 运行历史：状态、开始/结束时间、job id、摘要/错误；可打开日志或对应任务。

## IPC

preload 暴露以下窄接口：

- `scheduleList()`
- `scheduleSave(input)`
- `scheduleDelete(id)`
- `scheduleToggle(id, enabled)`
- `scheduleRunNow(id)`
- `scheduleRuns(id)`
- `scheduleJobLog(jobId)`

主进程负责校验 id、cron、projectId、prompt 长度和路径；renderer 不接受任意文件路径或任意命令参数。

## 邮件

复用 `src/mail/index.ts` 的配置和 SMTP 发送实现，新增面向结果通知的公开函数，而不是复制 nodemailer 配置。通知规则：

- 仅在 job 终态 `succeeded` 或 `failed` 时尝试发送。
- 不发送 `running` 开始通知。
- `notifyEmail=false` 时标记 `skipped`。
- 邮件配置不完整时标记 `skipped`。
- SMTP 异常时标记 `failed`，不改变 job 状态。
- 邮件正文使用纯文本和 HTML，模型/任务输出必须 HTML 转义。

## 测试

### 核心层

- schedule 元数据创建、更新、删除和持久化。
- cron 命中、分钟去重和禁用跳过。
- 运行记录成功/失败状态和原子写入。
- 结果邮件主题、纯文本/HTML 内容和 HTML 转义。
- 邮件未配置、通知关闭、SMTP 失败不改变 job 终态。

### work-app

- IPC 参数校验和状态返回。
- schedule 与 project 映射。
- 立即运行生成 job/run 记录。
- schedule 运行历史读取和日志限制。
- renderer 侧栏入口、列表空态、启停和结果状态渲染逻辑。

### 验证

- 根 `npm test`。
- `npm run typecheck`。
- `npm run typecheck --workspace mocode-desktop`。

## 实现决策

- 采用方案 B，不在 Electron 主进程内新增独立定时器。
- 每次运行创建独立后台 job 和独立运行记录，不复用上次会话。
- 默认结果邮件开启，但邮件配置缺失时只记录 skipped，不阻断执行。
- 不发送开始邮件，只发送成功/失败结果邮件。
- 先实现共享数据/执行链和测试，再实现 IPC 与页面，最后做完整验证和英文 Conventional Commit。
