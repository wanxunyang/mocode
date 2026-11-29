# work-app 打包 Runbook

适用于 `packages/work-app`（Electron 桌面端 `mocode-desktop`）。它与根包 `mocode-ai` 的 npm 发布是两条独立链路：根包发 registry，本包出**安装包**。

## 1. 为什么是安装包而不是 npm 包

`work-app` 是壳，启动时要拉起外部 agent host 子进程（`packages/runtime/src/host-client.ts` 的 `resolveHostPath`）。发 npm 包的话用户还得自己装 `mocode-ai`，否则开箱即报 `Cannot locate mocode-agent-host`；而它的受众是终端用户，要求先装 Node 再 `npm i -g` 是劝退级门槛。安装包把 host 一起 bundle，双击即用。

## 2. 目录分层（打包后的形状）

```
MoCode/
├─ MoCode.exe                           ← Electron 运行时，同时兼任 host 的 node（ELECTRON_RUN_AS_NODE=1）
└─ resources/
   ├─ app.asar                          ← work-app/dist（main + renderer + 字体，~10MB）
   └─ mocode-ai/                        ← extraResources，asar 之外，~24MB
      ├─ bin/mocode-agent-host.js
      ├─ dist/                          ← mocode host 产物
      ├─ package.json
      └─ node_modules/                  ← 生产依赖闭包（114 个包）+ @mocode/* workspace 包
```

**host 必须在 asar 之外**：它是被 spawn 的子进程，asar 内文件在 Windows 上没有真实路径，spawn 必失败。所以走 `extraResources` 而不是 `files`。

## 3. 一键打包

```powershell
cd F:\mocode
npm run build:electron              # 根包 + protocol/runtime + 两个 Electron 子包
npm run pack:win --workspace mocode-desktop
```

`pack:win` = `build:electron`（`npm --prefix ../.. run build` 重建根包 dist + protocol/runtime，再编 work-app 自身）→ `stage:host` → `electron-builder --win -c.npmRebuild=false` → `node scripts/verify-pack.mjs`，从仓库任何状态跑都自包含，不依赖上次构建的残留 dist。产物在 `packages/work-app/release/`：

- `MoCode-1.1.0-setup.exe`（NSIS 安装向导）
- `MoCode-1.1.0-setup.exe.blockmap`（增量更新用）
- `win-unpacked/`（免安装形态，便于调试）

想先看目录结构不打包安装器：`npm run pack:dir --workspace mocode-desktop`。

## 4. stage:host 在做什么

`packages/work-app/scripts/stage-host.mjs` 在打包前把 host 摆成 `build/mocode-ai/`：

1. 拷 `bin/` + `dist/` + `package.json`（三者缺一 host 起不来）
2. 从 `mocode-ai` 的 dependencies 出发算**依赖闭包**（Node 解析规则逐级向上找 `node_modules`），输出 114 个包
3. 排除 `playwright`（换 `playwright-core`）、`misans`（43MB，字体已拷进 renderer）、构建期依赖
4. **workspace 内部包**：扫 `dist`/`bin` 产物里的链接期裸导入（静态 import 含多行形态、动态 import()、`require()`/`require.resolve()`），`@mocode/*` 不在 npm 闭包里（`@mocode/protocol` 挂在根 devDependencies），从 `packages/<name>` 拷 `dist + package.json` 进 stage 的 `node_modules/`
5. **导入终检**：用 `createRequire` 从每个产物文件真实解析它的全部裸导入（`OPTIONAL_BARE_IMPORTS` 里的可选运行期依赖除外，如 `mocode-pet-app`——解析失败有降级路径），解析结果必须落在 `build/mocode-ai/` 之内 —— 否则说明闭包有缺口、在仓库里靠上层 `node_modules` 侥幸通过，直接**抛错中断**
6. 缺任何一个依赖直接**抛错中断**——不能在用户机器上才暴露

产出 `STAGED-DEPENDENCIES.json` 记账（含 `workspacePackages` 字段），便于核对与排查缺包。

> **历史教训（第 4/5 步的由来）**：`src/host/protocol.ts` 值导入 `@mocode/protocol/host`，但它是 devDep 不在闭包里 → 打出来的包缺它 → host 在用户机器上起来即退（`ERR_MODULE_NOT_FOUND`）。而仓库内的 `win-unpacked` 自测发现不了：Node 沿目录向上解析撞到 `F:\mocode\node_modules`（workspace 链接）就侥幸过了。所以冒烟必须在**仓库外**做（见 §9）。
>
> **2026-11-15 之后**：根包已把 `HOST_PROTOCOL_VERSION` 收回 `src/host/protocol.ts` 内定义，宿主不再对 `@mocode/protocol` 有**运行时**依赖（只剩 `import type`，编译期擦除）。于是 `stage-host` 不再拷它、`verify-pack` 也不再断言它存在 —— 那一项改成了「产物裸导入全部落在包内」的通用检查。`tests/host/protocol-version.test.ts` 守住两处版本号一致，并禁止宿主入口再出现对 `@mocode/protocol` 的值导入。

## 5. 浏览器能力的降级链（关键设计）

桌面版**不分发 Chromium**（省 ~150MB + 免 `playwright install`）。`src/runtime/browser-manager.ts` 按序尝试：

| 档 | driver | 可执行文件 |
|---|---|---|
| 1 | `playwright` / `playwright-core` | 自带 Chromium |
| 2 | 同上 | 系统 Edge（`channel: 'msedge'`） |
| 3 | 同上 | 系统 Chrome（`channel: 'chrome'`） |

driver 解析也是两档（全量 `playwright` → `playwright-core`），CLI 版有全量包时优先用它，桌面版只有 core。任一档成功即返回；全失败才抛错并给出「装 Chrome/Edge 或 `npx playwright install chromium`」指引。

Windows 自带 Edge，命中率接近 100%，用户无感。**验证方法**：把 `PLAYWRIGHT_BROWSERS_PATH` 指向空目录，若还能启动就证明走的是系统浏览器。

## 6. 图标

`assets/icon-source.png` 是母图（1024 × 1024，透明底、无底板，由早期带深蓝圆角底板的 `icon.png` 抠出）。脚本优先读它，读不到才退回 `icon.png`；换图标时也可直接传一张至少 1024 × 1024 的方形 PNG。在安装了 Python 和 Pillow 的环境里运行：

```powershell
node packages/work-app/scripts/gen-app-icon.mjs            # 用 icon-source.png
node packages/work-app/scripts/gen-app-icon.mjs "新图标.png"
```

- `icon.png` — 1024 母图的副本，开发态窗口图标（`src/main.ts`）和 macOS 打包读它
- `icon.ico` — Windows，**必须多尺寸**（单 256×256 会让任务栏/文件列表小图标糊）
- `icon.icns` — macOS
- `icons/*.png` — Linux 多尺寸目录
- `icon-mark.png` — 首页标语旁的透明小狐狸，单独维护（与母图同一只狐狸、不同画风，**不要**拿它当打包母图）
- `agent-avatar.png` — Agent 回复区使用的透明头像，单独维护

## 7. 联网下载项与镜像

electron-builder 需要四样：electron zip、`winCodeSign`、`nsis`、`7zip`。国内直连 GitHub 常超时，设镜像：

```powershell
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
```

缓存位置 `%LOCALAPPDATA%\electron-builder\Cache`、`%LOCALAPPDATA%\electron\Cache`。

**已知坑：winCodeSign 解压失败**（非管理员无法创建符号链接，报 `Cannot create symbolic link ... libcrypto.dylib`）。它只影响包内 macOS 的 dylib，Windows 换图标靠的是同包里的 `rcedit-x64.exe`，那份通常是解压成功的。补法：把 `winCodeSign/<随机数字>/` 复制成 `winCodeSign/winCodeSign-2.6.0/`，electron-builder 就会认这个缓存目录。

## 8. 跨平台限制

**electron-builder 不能在 Windows 上产出 macOS 包**。三平台配置都已写在 `package.json` 的 `build` 字段里，但实际产出要各平台本机执行：

```powershell
npm run pack:win   --workspace mocode-desktop    # Windows 本机
npm run pack:mac   --workspace mocode-desktop    # 需 macOS
npm run pack:linux --workspace mocode-desktop    # 需 Linux / WSL
```

mac 分发还需要签名与公证（Apple Developer 证书），否则用户首次打开会被 Gatekeeper 拦。这一块配置（`mac.hardenedRuntime`、`notarize`）需拿到证书后再补。

## 9. 打包后必查（已自动化）

`pack:*` 脚本末尾自动跑 `node scripts/verify-pack.mjs`，任一项不过就以非零码退出、打包算失败。它检查：

1. **目录分层**：`resources/app.asar` + `resources/mocode-ai`（宿主必须在 asar 之外）
2. **宿主入口 + 裸导入自洽**：`bin/mocode-agent-host.js`、`dist/host/stdio.js`、`package.json`；再把 `bin/`+`dist/` 里每个裸导入用 `createRequire` 真实解析一遍，落点必须在 `resources/mocode-ai/` 之内（不维护包白名单，产物导入什么就要求什么）
3. **原生模块已解包**：`app.asar.unpacked/node_modules/node-pty/**` 下有 `.node`/`.dll`（asar 内的原生模块无法 dlopen），语音的 `sherpa-onnx-*` 同理
4. **宿主冒烟**：把 `mocode-ai` 拷到系统临时目录（**仓库外**）再拉起，等它自报 `runtime_ready`
5. **产物清单**：安装包文件名与体积

```powershell
cd packages\work-app
node scripts\verify-pack.mjs            # 只验已有产物
node scripts/verify-pack.mjs --skip-smoke   # 跳过拉起宿主
```

第 4 条的关键是**不能在仓库内测**：`win-unpacked` 留在 `F:\mocode` 里时，Node 会沿目录向上撞到仓库根 `node_modules`，缺包也侥幸解析通过 —— 历史上 `@mocode/protocol` 缺包就是这样漏检的。脚本会断言临时目录在仓库外。

手工复核仍在需要时可用（脚本不做的事）：

```powershell
# 用户不装 Node 也能跑：把 exe 当 node 用
$env:ELECTRON_RUN_AS_NODE = "1"
& "packages\work-app\release\win-unpacked\MoCode.exe" -v
#    期望：打印 node 版本号
Remove-Item Env:\ELECTRON_RUN_AS_NODE
```

**验完记得清掉 `ELECTRON_RUN_AS_NODE`** —— 它泄漏进 shell 会让后续 electron 调用被当成 node 跑，报错信息还长得像「模块找不到」。

## 10. 环境相关的坑

- **不要写 `build.asarUnpack`**（本仓踩过，2026-11-15）：npm workspaces 下 `node_modules/@mocode/*` 是指向 `packages/*` 的软链，而 `asarUnpack` 一旦配置，builder 会对**每一个**待打包文件调用 unpack 过滤器，过滤器用真实路径算相对路径 → `F:\mocode\packages\protocol\dist\*.map must be under F:\mocode\packages\work-app\`，打包直接失败（`-c.asarUnpack=null` 也救不了，过滤器创建即抛）。
  原生模块的解包交给默认的 `smartUnpack` 即可：它按「路径含 `node_modules` + 文件是 `.node`/`.dll`/`.exe` 或二进制无扩展名」判定，node-pty 与 sherpa-onnx 都能命中。解包结果由 `scripts/verify-pack.mjs` 第 3 项验收 —— **用产物验收代替配置声明**，以后新增原生依赖也不必再改 build 字段。
- **`-c.npmRebuild=false` 必须带**：workspaces 下 builder 会给 appDir 跑 `npm install --production`，作用域是根项目，会把 hoisted 的 devDependencies 删掉（之后报「找不到 tsc」）。脚本里已固化。
- **打包产物删不掉**（`EBUSY` / `WinError 32` / 回收站失败）：本机有 safe-delete 钩子把删除路由到回收站且 fail-closed，加上 Windows 安全软件对新文件的短暂句柄，会让单次 `rmtree` 失败。带退避重试可解；必要时 `CODEBUDDY_SAFE_DELETE_ENABLED=0` 关掉钩子。文件本身没被锁（`r+` 能打开）——别去杀进程。
- **release 目录残留会打断重跑**：第二次打包时 app-builder 清空 `win-unpacked` 会撞上残留锁，只抛一段 Go 栈 + `ERR_ELECTRON_BUILDER_CANNOT_EXECUTE`，看不出该做什么。现在 `pack:*` 的第一步固定是 `node scripts/clean-pack.mjs <平台>`：它先删 `release/<平台>-unpacked`，删不动就把**具体是哪个文件被占**列出来并给出三条处置建议（关掉从 release 启动的 MoCode / 重启终端或机器 / 确认没有别的打包在跑），以非零码退出，不会走到 electron-builder 才莫名其妙地失败。用 `-c.directories.output` 换了输出目录时，要给这个脚本设同样的 `MOCODE_PACK_OUTPUT`，否则清的是老目录。
  这类占用通常是**孤儿句柄**：进程已退出但引用计数没释放，删除、重命名都报 sharing violation，而 Restart Manager（`RmGetList`）查不到持有者 —— 别去找进程杀，重启后自然释放。
- **`signAndEditExecutable: false`** 只在无法补齐 winCodeSign 缓存时作为临时退路；关掉后 exe 图标不会换（仍是默认 Electron 图标）。正常应保持开启。
- **临时目录删不掉（EPERM）**：冒烟拉起宿主后立刻删 `<tmp>/mocode-pack-smoke-*` 会撞锁。`verify-pack.mjs` 已等子进程真正退出再删，删不掉只打 note 不算失败。
