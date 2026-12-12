# Flow-Vids Studio（制片与字幕工作台）

一款面向 Google Flow / Google Vids 批量视频制片与多语种离线字幕对齐的跨平台桌面工作台（Electron 44 + React 19 + TypeScript 5.9 + Node 24 内置 SQLite）。

应用内包含两个完全独立、零干扰的横向工作区：
1. **视频制片（Page 1）**：多源导入图片/文案（手动新建、本地图片与目录拖拽、Google Drive / Google Photos 链接、Google 表格 / Excel 剪贴板批量导入）→ 可调音节阈值自动分句与模型时长分桶 → 提示词模板渲染与积分预算 → 多浏览器拉模型并行跑图（Flow 6 款模型 + Google Vids）→ 自动下载、片段质检与智能双模 FFmpeg 拼接 → 离线强制对齐生成 SRT → 一键送入「批量对字幕」。
2. **批量对字幕（Page 2）**：独立的多语种（内置缅甸语 `my` + 可插拔 `LanguagePack`）离线音视频批量对字幕工作台，支持 Google 表格/文档粘贴、Zawgyi 自动转 Unicode、暗房音频波形与独立黄色播放头精调（`-50ms` / `+50ms`、拖拽边缘、`Ctrl+Z` 撤销）及批量 SRT 导出。

---

## 核心特性

- **零侵入多浏览器协同**：桌面端绝不自动启动或关闭用户浏览器。在任意手动打开的 Chromium 浏览器（Chrome / Edge / Brave / 指纹浏览器）中加载无状态 MV3 扩展，即自动连接本地桥接 `ws://127.0.0.1:18788/bridge`。
- **静默积分调度与限额切号**：
  - 按 Google 账号邮箱聚合积分余额与在途预占（`可用余额 - 在途预占 >= 单次成本`）。
  - 余额不足或为 0 的 Flow 账号**静默不领单**（不弹报错、不计失败、不打断其他窗口）。
  - 仅在真正触发 Vids 限额、Flow 429/403 限流或登录失效时，将任务归还任务池并对该账号设置轻冷却，由其他可用浏览器接力续跑（按图片 SHA-256 亲和度自动补传缺失图片）。
- **支持 Flow 全系列 6 款模型 + Google Vids**：
  - `Omni 1.1 Flash`（4s / 6s / 8s / 10s）
  - `Veo 3.1 - Lite`（8s）
  - `Veo 3.1 - Lite [Lower Priority]`（8s）
  - `Veo 3.1 - Fast`（8s）
  - `Veo 3.1 - Quality`（8s）
  - `Veo 2`（8s）
  - `Google Vids (Veo)`（3s–10s，每日配额模式，自动禁用尾帧）
  - 内置可编辑积分单价矩阵，并在每次跑图前后比对真实余额差值给出单价校准建议。
- **智能双模 FFmpeg 拼接 + 片段锚定离线字幕**：
  - 同规格片段走无损 `-f concat -c copy -movflags +faststart`；规格不一致或含无音轨片段时自动切标准重编码并补齐 `anullsrc` 静音轨（支持 `libx264` 及 LGPL `libopenh264` 自动回退）。
  - 基于 Silero VAD v5 + Meta MMS-FA INT8 ONNX 在独立 `UtilityProcess` 中完成离线强制对齐（Windows 优先 DirectML、macOS 默认 CPU），彻底避免退出死锁。
- **纯官方组件中心（100% 离线可控）**：
  - 所有离线组件仅从官方源直连下载（模型：`https://huggingface.co/...`；FFmpeg/ffprobe：`https://github.com/BtbN/FFmpeg-Builds/releases/...`），自动继承系统代理，全程 SHA-256 与 Zip-Slip 防护，支持自动复用本机已有组件及手动离线目录导入。
- **干净的生命周期**：任务完成、停止或退出应用时自动关闭插件新建的临时标签页、卸载 `chrome.debugger` 并清理临时缓存文件。

---

## 浏览器扩展安装方法

1. 启动桌面端 `Flow-Vids Studio`，点击右上角「多浏览器负载池」抽屉中的 **打开插件目录**（开发态位于 `extension-build/`，打包态位于 `resources/extension/`）。
2. 在 Chrome / Edge / Brave / 指纹浏览器中打开 `chrome://extensions/`，开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择上述插件目录即可。
4. 在该浏览器中打开 Google Flow（`https://flow.google.com/`）或 Google Vids（`https://docs.google.com/videos/`）并登录 Google 账号，桌面端将自动识别上线与积分余额。

---

## 开发与构建命令

需要 Node.js >= 24.0.0（使用内置 `node:sqlite`）。

```bash
# 安装依赖
npm install

# 全量类型检查（shared / main / renderer / extension）
npm run typecheck

# 构建主进程、渲染进程与 MV3 扩展
npm run build

# 运行全量单元测试与集成测试
npm test

# 运行真实 Electron 端到端与视觉冒烟测试（开发态 / 打包态）
node tests/electron-e2e-smoke.mjs
node tests/electron-e2e-smoke.mjs --packaged-only

# 打包 Windows 便携版（release/win-unpacked）
npm run package:win

# 打包 macOS Apple Silicon DMG
npm run package:mac
```
