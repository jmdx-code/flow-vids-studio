# Flow-Vids Studio（制片与字幕工作台）

一款离线优先、面向 **Google Flow / Google Vids 批量视频制片** 与 **多语种离线强制对齐字幕** 的跨平台桌面工作台（Electron 44 + React 19 + TypeScript 5.9 + Node 24 内置 `node:sqlite`）。

应用内包含两个完全独立、零干扰的横向工作区：
1. **视频制片（Page 1）**：多源导入图片与文案（手动新建、本地图片与目录拖拽、Google Drive / Google Photos 链接、Google 表格 / Excel 剪贴板批量导入）→ 可调语速/音节预算自动分句与时长分桶 → 提示词模板渲染与多账号积分预算 → 多浏览器集群并行生成（Google Flow + Google Vids）→ 语音核对（VAD/MMS-FA）与可选的漏读补跑 → 首尾长静音智能裁切 → 智能双模 FFmpeg 拼接 → 片段锚定离线字幕对齐与 SRT 导出 → 一键送入「批量对字幕」。
2. **批量对字幕（Page 2）**：独立的多语种（内置缅甸语 `my` + 可插拔 `LanguagePack`）离线音视频批量对字幕工作台，支持 Google 表格/文档粘贴、Zawgyi 自动转 Unicode、字幕预设与发音词典、多语种 TTS 朗读试听、暗房音频波形与独立播放头精调（`-50ms` / `+50ms`、拖拽边缘、单条/整行锁定、`Ctrl+Z` 撤销）及批量 SRT 导出。

---

## 下载安装

直接前往 [GitHub Releases](https://github.com/jmdx-code/flow-vids-studio/releases) 下载最新预编译安装包（含 `SHA256SUMS.txt` 校验文件）：

- **Windows (x64)**：`Flow-Vids-Studio-Setup-<version>-x64.exe`（NSIS 安装包）或 `Flow-Vids-Studio-<version>-win-x64.zip`（免安装便携包）
- **Apple 芯片 Mac（M 系列）** 使用 `Flow-Vids-Studio-<version>-mac-arm64.dmg`
- **Intel Mac** 使用 `Flow-Vids-Studio-<version>-mac-x64.dmg`

### Mac 首次使用与升级

在「关于本机」查看芯片类型，选择对应的 DMG。退出旧版后将新应用拖入「应用程序」文件夹。当前 DMG 使用本地签名，未经过 Apple 公证。

打开「设置 → 离线组件中心」。已有本机组件时应用会尝试复用。缺少组件时点「仅下载 FFmpeg」或「一键下载缺失组件」，确认 FFmpeg 和 ffprobe 两项都显示就绪。v1.0.0 出现 `FFMPEG_UNSUPPORTED_PLATFORM` 时请先升级。

如无法连接 GitHub，可通过「手动导入本地 FFmpeg 目录」选择同时含有 `ffmpeg` 和 `ffprobe` 的目录。应用会检查常见的 Homebrew 和 MacPorts 安装目录。手动导入的程序会在本机执行，请仅使用可信来源。

---

## 核心特性

### 1. 零侵入多浏览器微集群协同
- 桌面端绝不自动启动或关闭用户浏览器。在任意手动打开的 Chromium 浏览器（Chrome / Edge / Brave / 指纹浏览器）中加载无状态 MV3 扩展，即自动连接本地桥接 `ws://127.0.0.1:18788/bridge`。
- 启动时自动将扩展同步到稳定的用户数据目录，只需在浏览器中加载一次；后续版本升级支持扩展文件自动同步与无感热重载。
- 支持每个浏览器窗口独立开关 Flow / Vids 服务、自定义别名、锁定指定 Flow 模型，以及在需要人工处理登录墙或校验时一键聚焦对应标签页。

### 2. 分层积分调度、限额切号与断线防重
- **单一权威规划器**：统一管理 Ultra 无限队列、Pro 付费积分池与 0 积分耗尽账号；明确配置为 0 积分无限模型（如 `Veo 3.1 - Lite [Lower Priority]`）的项目绝不由非 Ultra 账号扣费代跑。
- **静默跳过与账号隔离**：按 Google 账号邮箱聚合可用余额与在途预占，余额不足或为 0 的账号静默跳过（不弹错误、不阻塞其他窗口）；同一邮箱多窗口自动并发隔离防撞车。
- **断线防重复提交（Auto-Claim）**：超时、重试或扩展重连前先复检页面卡片与已生成素材，命中即直接认领下载，避免重复提交扣积分，并支持手动一键认领浏览器已完成片段。
- **限额接力与素材去重**：触发 Vids 配额、Flow 限流或登录失效时自动轻冷却并由其他可用浏览器接力续跑，按图片 SHA-256 去重并在切号时自动补传缺失参考图。

### 3. 支持的生成模型（Flow + Vids + 动态探测）
- **Google Flow**
  - `Omni 1.2 Flash`（3s–10s，720p / 1080p，支持首尾帧）
  - `Veo 3.1 - Lite`（8s，720p / 1080p，支持首尾帧，Ultra 账号自动按折后单价核算）
  - `Veo 3.1 - Lite [Lower Priority · Ultra无限刷]`（8s，0 积分无限队列，仅 Ultra 账号可用）
  - 支持从实时 Flow 页面自动探测并动态注册新上线模型；历史已下架模型（如 `Omni 1.1 Flash`、`Veo 3.1 - Fast/Quality`、`Veo 2`）仅保留历史项目只读兼容。
- **Google Vids**
  - `Google Vids (Veo)`（3s–10s，720p，每日配额模式，自动禁用尾帧）
- 内置可编辑积分单价矩阵，并在每次跑图前后比对真实余额差值给出校准建议。

### 4. 一键批量流水线、语音质检与智能双模拼接
- **一键批量执行**会依次生成片段、核对语音、裁切静音、合并视频、对齐字幕并导出 SRT。
- **黄色提示**表示对齐置信度偏低、语速异常或语音分析不可用。仅核对时忽略表情符号，保留原文和视频，继续合并。
- **红色提示**表示未检测到有效人声、语音时长明显不足或疑似截尾。启用补跑时最多补跑一次，可能消耗当前模型的积分。补跑前备份原片，无法调度或补跑中断时优先保留原片。黄红提示都可直接试听，是否再重跑由用户决定。
- **提交后等待中断**时，重新连接或点击运行会先查找原片。未找到的任务保留待核查状态，批量运行不会直接重新提交。确认浏览器中没有可认领的成片后，再使用单段重跑。
- **超时与故障恢复**中，单段语音分析超过 30 秒会标黄。单次浏览器生成与下载最多等待 12 分钟，另留 3 秒响应取消。自动对字幕的等待上限按成片时长的 3 倍计算，最短 2 分钟、最长 1 小时。字幕失败时保留成片，可单独重新对齐。合并出错时保留片段，排除错误后可重新合并。
- **首尾静音自动裁切与单片段精修**：自动检测并裁除片段首尾冗长静音（保留自然气口），支持单片段独立预览、手动调整裁剪区间及单段重跑后自动重拼。
- **智能双模 FFmpeg 拼接**：无裁剪且规格一致时走无损 `-f concat -c copy -movflags +faststart`；启用裁剪、规格不一致或含无音轨片段时自动切标准重编码并补齐静音轨（支持 `libx264` 及 LGPL `libopenh264` 自动回退）。

### 5. 离线强制对齐字幕与组件中心
- 基于 **Silero VAD v5 + Meta MMS-FA INT8 ONNX** 在独立 Electron `UtilityProcess` 中执行离线强制对齐（Windows 优先 DirectML、macOS 默认 CPU），彻底隔离原生推理线程、避免退出死锁。
- 模型从 Hugging Face 获取，Windows 使用 [BtbN](https://github.com/BtbN/FFmpeg-Builds/releases) 压缩包，macOS 使用 [ffmpeg-static b6.1.1](https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1) 对应 CPU 的独立程序。应用验证下载大小和 SHA-256，在 Mac 上额外验证两项程序的执行权限和版本，再切换到新组件。

### 6. 本地安全设计
- Electron 主窗口默认开启 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、严格 CSP 与主帧 IPC 来源校验。
- 本地 HTTP/SSE/WS 与音频流服务仅监听 `127.0.0.1`，强制 `Host` 校验与每会话随机 Token 认证；外部图片抓取内置 IPv4/IPv6 SSRF 防护与重定向重检。

---

## 浏览器扩展安装方法

1. 启动桌面端 `Flow-Vids Studio`，点击顶部「多浏览器负载池」中的 **打开插件目录**（应用会自动将内置扩展同步到稳定的用户数据目录，升级无需重新选目录）。
2. 在 Chrome / Edge / Brave / 指纹浏览器中打开 `chrome://extensions/`，开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择上述打开的目录即可。
4. 在该浏览器中打开 Google Flow（`https://flow.google.com/` 或 `https://labs.google/fx/tools/flow`）或 Google Vids（`https://docs.google.com/videos/`）并登录 Google 账号，桌面端将自动识别上线状态、套餐等级与积分余额。

---

## 开发、测试与发版

需要 **Node.js >= 24.0.0**（使用内置 `node:sqlite`）。

```bash
# 安装依赖
npm install

# 全量类型检查（shared / main / renderer / extension）
npm run typecheck

# 构建主进程、渲染进程与 MV3 扩展
npm run build

# 在项目根目录运行回归测试，集成测试使用模拟浏览器和临时文件
# PowerShell 下使用 $env:STUDIO_E2E_ROOT = (Get-Location).Path
export STUDIO_E2E_ROOT="$PWD"
npm test -- --maxWorkers=3

# 单独检查调度与故障恢复
npm test -- tests/orchestrator/orchestrator-boundaries.test.ts tests/orchestrator/multi-account-regression-matrix.test.ts tests/orchestrator/orchestrator-qa-batch.test.ts tests/orchestrator/orchestrator.test.ts --maxWorkers=2

# 运行 Electron 端到端冒烟测试（开发态 / 打包态）
node tests/electron-e2e-smoke.mjs
node tests/electron-e2e-smoke.mjs --packaged-only

# 本地打包 Windows 目录版（release/win-unpacked）
npm run package:win

# 在 Apple 芯片 Mac 上打包原生 DMG
npm run package:mac

# 在 Intel Mac 上先安装包含 darwin/x64 原生库的 ONNX Runtime，再打包
npm install --ignore-scripts --no-save onnxruntime-node@1.23.2
npm run package:mac
```

### 标签自动构建与发布（GitHub Actions）

仓库已配置 [.github/workflows/release.yml](.github/workflows/release.yml)。可在 main 分支运行 Release Desktop Builds，默认仅验证构建，勾选 publish 后才会在全部验证通过后创建新版本标签并发布。也可按以下方式通过标签触发。

1. 更新 `package.json` 中的 `version` 并提交到 `main`；
2. 创建并推送 `v*` 标签，即可自动并行构建 Windows（x64 NSIS `.exe` + 便携 `.zip`）与 macOS（arm64 与 x64 两种 `.dmg`）并发布到 GitHub Releases（附带 `SHA256SUMS.txt`）：

```bash
git tag -a v1.0.1 -m "Release v1.0.1"
git push origin main
git push origin v1.0.1
```
