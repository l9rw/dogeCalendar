# dogeCalendar

一个基于 Tauri 2、React 和 TypeScript 构建的轻量跨平台桌面日历。

[English](./README.md)

本应用通过 Windows 任务栏时间控件或 macOS 菜单栏图标打开日历面板，提供月视图、农历日期、节假日标记、世界时钟、天气及日期详情。目前仍是原型阶段，部分日历数据为近似值或尚不完整。

## 当前状态

已实现：

- Tauri 2 桌面面板，可通过 Windows 任务栏时间控件或 macOS 菜单栏图标打开
- 固定 7 列 × 6 行月历网格，支持月份、年份选择和返回今天
- 月视图和年视图，支持离线农历、节气及可选黄历
- 月历上的个人倒计时，支持一次性、每天、每周、每月和公历或农历每年提醒。休眠或重启后，每个事件可静默标记已错过，也可仅补发最近一次。
- 公农历互查和日期计算器；有年度调休数据时，可计算中国节假日和补班后的工作日、休息日数
- 可搜索的世界时钟、12/24 小时制和持久化的城市选择
- 市场参考行情，支持 A 股、港股、美股自选、主要指数及部分宏观指标
- Open-Meteo 天气，支持按所选日期匹配预报、切换摄氏或华氏温度，可选在日历顶部显示当前温度
- 日期详情模块可独立显示或隐藏、调整顺序，并在设置旁实时预览
- 应用内签名更新，支持下载进度显示及安装前取消下载
- 跟随系统/浅色/深色主题、设置面板及 macOS 菜单栏图标样式
- 关闭面板时隐藏，不直接退出应用
- 桌面透明、无边框、跳过任务栏窗口配置
- 小屏幕和移动宽度下的响应式布局

规划中：

- 完整且经校验的农历、节气及逐年法定节假日/调休数据
- 自定义节假日覆盖
- SQLite 存储（当前设置和缓存使用本地 JSON 文件）
- 系统日历集成和云同步

## 技术栈

- [Tauri 2](https://tauri.app/)：桌面应用壳、窗口和系统托盘
- [React 19](https://react.dev/)：用户界面
- [TypeScript](https://www.typescriptlang.org/)：类型安全的前端开发
- [Vite](https://vite.dev/)：开发服务器和前端构建
- [Rust](https://www.rust-lang.org/)：Tauri 原生层
- [Zustand](https://zustand.docs.pmnd.rs/)：管理世界时钟、定位和天气的前端状态

## 环境要求

开发 Tauri 桌面端前，需要准备：

- Node.js 20.19+ 或 22.12+（Vite 7 要求）
- npm
- Rust stable 工具链
- Tauri 2 对应的系统开发依赖

Windows 开发环境通常还需要：

- Microsoft Visual Studio Build Tools，并安装 C++ 桌面开发工作负载
- WebView2 Runtime

macOS 桌面开发还需要：

- Xcode Command Line Tools

完整的平台依赖请明确参考 [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)。

## 安装依赖

```bash
npm install
```

## 开发

### 浏览器预览

可启动 Vite 前端开发服务器：

```bash
npm run dev
```

该方式适合快速查看 React UI，但不会启动 Tauri 托盘和原生窗口行为。

### macOS 桌面开发

1. 安装 Xcode Command Line Tools（仅开发 macOS 桌面版不必安装完整 Xcode）：

   ```bash
   xcode-select --install
   xcode-select -p
   ```

2. 安装 Node.js 20.19+（20.x）或 22.12+、npm 和 Rust stable。以下示例使用 [Homebrew](https://brew.sh/)；已安装 Node.js 或 Rust 的机器可跳过对应安装命令。Homebrew 安装的 `rustup` 需要将其命令目录加入 `PATH`（`brew --prefix` 同时适用于 Apple Silicon 和 Intel）：

   ```bash
   brew install node rustup
   export PATH="$(brew --prefix rustup)/bin:$PATH"
   rustup default stable
   node --version
   npm --version
   rustc --version
   cargo --version
   ```

   为使新终端也能找到 Rust，将上述 `export PATH=...` 一行加入 `~/.zshrc`，然后重新打开终端。若使用其他方式安装 Rust，无需重复安装 `rustup`，只需确认 `rustc` 和 `cargo` 可用。

3. 在项目根目录安装依赖并启动原生开发模式：

   ```bash
   npm install
   npm run tauri:dev
   ```

主窗口默认隐藏；macOS **菜单栏状态图标**（不是窗口左上角的标题栏按钮）是入口。左键点击图标在按钮下方打开或收起日历，点击面板外也会收起；右键点击图标可打开应用内菜单，包含设置和退出。应用不显示 Dock 图标，因此退出请使用应用内菜单，或在运行开发命令的终端按 `Ctrl+C`。浏览器模式 `npm run dev` 不会显示菜单栏图标。

Tauri 配置中的开发地址为 `http://localhost:1420`。构建 macOS 应用可运行 `npm run tauri:build`；项目为透明窗口启用了 `macOSPrivateApi`，使用此私有 API 的构建不能提交 Mac App Store。

### 其他桌面平台

安装相应平台依赖后，启动 Tauri 开发模式：

```bash
npm run tauri:dev
```

开发模式下主窗口默认隐藏。Windows 上可左键点击任务栏时间控件切换面板，右键点击打开应用内菜单。

## 构建

### 构建前端

执行 TypeScript 类型检查并生成 Vite 静态资源：

```bash
npm run build
```

输出目录为 `dist/`。

### 构建桌面安装包

构建 Tauri 桌面应用和对应安装包：

```bash
npm run tauri:build
```

构建产物会输出到 `src-tauri/target/release/` 下的 Tauri bundle 目录。具体格式取决于当前操作系统和 Tauri 的 bundle 配置。

macOS 上，如果下载的应用因未公证而被系统阻止打开，请先确认下载来源可信，再执行以下命令移除隔离属性：

```bash
xattr -dr com.apple.quarantine "/Applications/dogeCalendar.app"
```

如果应用未安装在 `/Applications`，请将路径替换为 `dogeCalendar.app` 的实际位置。仅下载后被 macOS 隔离的构建需要执行此命令，`npm run tauri:dev` 无需执行。

## 常用脚本

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 启动 Vite 前端开发服务器 |
| `npm run build` | 类型检查并构建前端 |
| `npm run preview` | 预览已构建的前端资源 |
| `npm run tauri:dev` | 启动 Tauri 桌面开发模式 |
| `npm run tauri:build` | 构建 Tauri 桌面安装包 |
| `npm run tauri` | 直接调用 Tauri CLI |

## 项目结构

```text
dogeCalendar/
├── src/
│   ├── App.tsx               # 日历、设置和日期详情界面
│   ├── components/           # 天气和世界时钟面板
│   ├── services/             # 日历数据及 Tauri IPC
│   ├── stores/               # 前端信息状态
│   ├── main.tsx              # React 入口
│   └── styles/
│       └── tokens.css        # 主题令牌、布局和响应式样式
├── src-tauri/
│   ├── src/
│   │   ├── lib.rs             # Tauri 应用及平台窗口行为
│   │   ├── commands/         # IPC 命令
│   │   ├── providers/        # 网络数据源
│   │   ├── services/         # 存储、天气、定位和世界时间
│   │   └── main.rs           # 原生应用入口
│   ├── capabilities/         # Tauri 权限配置
│   ├── icons/                 # 应用图标
│   ├── Cargo.toml             # Rust 依赖和 crate 配置
│   └── tauri.conf.json        # 窗口、构建和打包配置
├── index.html
├── package.json
└── vite.config.ts
```

## 当前交互

- 月历中的小圆点表示当天有个人倒计时。在“设置 > 模块”中开启倒计时详情模块后，可从日期详情查看当天事件或新建倒计时。在日历设置中可将最近事件与节假日倒计时并列显示，也可在底部模板中使用 `{nextEvent}`。
- 通过日期详情的布局按钮或“设置 > 模块”，可显示、隐藏及调整农历、倒计时、天气和黄历的顺序，并实时预览；天气和黄历还需启用对应的应用模块。
- 按 `Ctrl+J`（macOS 为 `Cmd+J`）可跳转到公历或农历日期、推算日期或计算日期差。日期差不计起日，计入止日；缺少年度调休数据时不估算工作日和休息日。
- 全局唤醒快捷键默认为 Windows 的 `Ctrl+Shift+D` 和 macOS 的 `Cmd+Shift+D`。可在日历设置中录制或输入新组合；遇到冲突时保留原快捷键。
- 用左右箭头或月份/年份选择器浏览；“返回今天”按钮可回到当前日期。
- 通过“更多”菜单打开世界时钟；在设置面板调整主题、定位和天气选项。
- 通过“更多”菜单打开市场行情，筛选报价并按代码管理最多 30 项自选。固定后重开主面板会直接显示行情；可见时按 30 秒周期刷新，收起后停止轮询。
- 关闭面板时应用会隐藏；Windows 可通过任务栏时间控件再次打开，macOS 可通过菜单栏图标再次打开。

## 架构方向

界面主要位于 `src/App.tsx`，日历数据位于 `src/services/calendarData.ts`，原生窗口行为位于 `src-tauri/src/lib.rs`。其他服务划分如下：

```text
React UI
  -> Zustand stores / Tauri IPC
Rust application services
  -> world time / weather / location / JSON storage
Platform adapters
  -> Windows tray + popup positioning
  -> macOS NSStatusItem + NSPanel positioning
```

世界时间、天气、定位、缓存及外部请求由 Rust 层处理；日历标记目前在前端计算。平台特定的窗口行为位于原生层。

## 隐私与数据说明

黄历、公农历互查和个人倒计时均可离线使用。系统提醒不会向第三方发送事件信息。只有启用 Bark 或 Server酱渠道后，才会向对应服务发送事件标题和时间；密钥保存在系统凭据库中。

联网天气会将坐标发送给 Open-Meteo。使用自动定位时，IP 定位服务会收到你的 IP 地址；使用已保存的手动位置可避免这次查询。定位、天气缓存及倒计时保存在本地，可在设置中清除定位和天气缓存。应用无需账号，也不提供云同步。

打开行情页且允许联网时，市场行情会向腾讯、新浪及东方财富公开接口发送所选代码。仅自选列表保存在本机，报价只缓存在内存，可能延迟或不可用；港股标注约 15 分钟延迟。数据仅供参考，不保证交易级实时性；商业使用或行情再分发需另行确认数据授权。

## 许可证

本项目采用 [Apache License 2.0](./LICENSE) 许可。你可以在遵守该许可证条款的前提下使用、修改和分发；完整条款及再分发要求请参阅 `LICENSE`。
