# dogeCalendar 宣传页

在仓库根目录运行 `npm run dev:pages` 预览页面，默认地址为 <http://localhost:1468/>。首次使用前运行 `npm ci`。

`npm run build:pages` 将页面输出到 `pages/dist/`。GitHub Pages 工作流在 main 分支的相关文件更新后构建并发布这个目录。网站资源放在 `pages/public/`，避免进入 Tauri 安装包。

## 交互演示

日历和短片都以 2026 年 9 月 18 日为示例。网页日历复用应用的农历计算和内置调休数据。任务栏、菜单栏和日期详情由网页模拟。中英文文案在 `index.html`，日历文案在 `calendar.js`。

## 宣传片

`artwork/dogeCalendar.blend` 包含 `light` 和 `dark` 两个场景。网页使用 Blender 5.3.1 和 EEVEE 渲染两个场景。运行 `artwork/banner.py` 后输出 3840 × 2160，30 fps，共 480 帧，时长 16 秒。贴图、立体声配乐和点击音效已打包。时间线上有 8 个镜头标记。

- Windows 通过任务栏时钟打开日历，切换系统短日期格式。
- macOS 通过菜单栏图标打开日历，把日期改为同时显示星期和日期。
- 在市场行情中输入沪市代码 600519，加入自选，再按 A 股筛选。

日历、设置和行情画面取自应用的 React 界面。桌面、系统设置反馈和鼠标操作由动画模拟。行情采用示例数据，网页不请求报价。

### 网页播放

首屏视频铺到导航栏下方。首次访问时静音播放一次，结束后回到第 0 秒并暂停，显示标题和下载按钮。开始播放后，页面在当前站点的 `localStorage` 中写入 `dogeCalendar-landing-intro-played`。刷新或再次访问会直接显示首帧。浏览器禁用本地存储时，无法跨访问记录播放状态。

滚出可视区域、进入后台或打开弹窗时，横幅会暂停。回到首屏时，只有先前正在播放的横幅会继续播放。系统启用“减少动态效果”时，需手动开始。选择“有声播放”可从头观看和下载当前主题的影片。切换外观时两个播放器分别保留进度。英文模式使用 `public/intro.en.vtt`，改动镜头后请同步校对字幕和网页片长。

页面按视频显示区域的物理像素宽度选片。触屏设备上，浏览器工具栏收放只改变页面高度时保持当前清晰度，旋转屏幕导致宽度变化时重新选片。4K 无法播放时回退至 1080p。若浏览器报告已开启节省流量模式，横幅使用轻量版，有声播放器使用 1080p。

| 显示宽度 | 静音横幅 | 有声播放与下载 |
| --- | --- | --- |
| 1600 像素及以下 | 1600 × 900 | 1920 × 1080 |
| 1601 至 1920 像素 | 1920 × 1080 | 1920 × 1080 |
| 1920 像素以上 | 3840 × 2160 | 3840 × 2160 |

资源位于 `public/`。日间视频分别为 `banner.mp4`、`dogeCalendar.mp4` 和 `dogeCalendar-4k.mp4`。横幅使用从第 1 帧提取的 `banner.webp`，有声播放器使用第 17 帧的 `poster.jpg`。夜间文件在扩展名前添加 `-dark`。

## 重新渲染

在仓库根目录运行以下命令。需要 Blender、带 libx264 的 FFmpeg 和 cwebp。两个场景的 BMP 序列约占 24 GB。脚本在渲染时调整镜头和开场日历的位置，给导航和标题留出空间。直接打开工程时仍是原始镜头。

```sh
mkdir -p pages/artwork/frames
blender -b pages/artwork/dogeCalendar.blend --python-exit-code 1 \
  --python-expr 'import bpy, pathlib; pathlib.Path("pages/artwork/frames/music.wav").write_bytes(bpy.data.sounds["music.wav"].packed_file.data)'
for theme in light dark; do
  blender -b pages/artwork/dogeCalendar.blend -S "$theme" \
    --python-exit-code 1 -P pages/artwork/banner.py -a
  sh pages/artwork/encode.sh "$theme"
done
```

等当前主题的 Blender 渲染进程退出后再编码，避免读到尚未写完的帧。编码脚本会逐帧解码三种分辨率的成片，检查每个文件是否包含 480 帧，以及画面底部是否出现异常黑块。遇到黑块时，按脚本报告的帧号检查并重渲染对应的 BMP 文件，然后重新编码。

输出位于 `pages/artwork/frames/site/`。检查两种主题的首帧、字幕、音画同步和播放清晰度后，将该目录内的文件复制到 `pages/public/`。同名替换视频时，递增 `main.js` 中的 `.mp4?v=2` 版本参数，避免浏览器复用旧视频缓存。运行 `npm run build:pages` 构建网站。也可用 `sh pages/artwork/verify.sh pages/public/*.mp4` 单独检查六个发布文件。
