# 像素检查

[English](README.md) · [Русский](README.ru.md) · [简体中文](README.zh.md)

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg) ![DSH >= 0.2.2-rc.1](https://img.shields.io/badge/DSH-%3E%3D%200.2.2--rc.1-555555)

设计稿与已实现页面之间的数值校验。插件增加工具 `pixel_validate`、命令 `/pixels`，以及右侧边栏中标为 **«Пиксели»** 的标签页。工具把参考图与实现结果比较——可以是一张已有截图，也可以用 headless Chrome 截取某个 URL——并按严格度配置返回判定：逐像素差异、分区差异、取样点的颜色 ΔE，以及你自己测量的文字与间距偏移。它不修改页面或设计稿，不评价页面好不好看，也不随包提供比较脚本：那些脚本是另一份本地安装。

## 新增内容

| 项目 | 作用 |
|---|---|
| 工具 `pixel_validate` | 把 `reference` 与 `implementation` 或与 `capture`（`url` 加视口）比较；可选 `target` 只比较一个元素或矩形，`fit` 处理尺寸不同的图片，JSON 文件增加分区、颜色、文字和间距检查。返回紧凑的 PASS/FAIL 摘要、未通过的条目和报告路径。 |
| 命令 `/pixels` | 不经过模型回合，重复本工作区上一次运行，或执行 `/pixels <ref> <impl> [profile]`。命令菜单中的条目会打开标签页。 |
| 右侧边栏标签页 «Пиксели» | 一个标签页类型（`pixel-lint`）：判定徽标、配置与图片尺寸、总体差异、每组的通过数与最差偏移、未通过的检查、`fit` 提示、参考图与实现图路径、报告路径，以及 **«Обновить»** 按钮。 |
| 路由 `GET /api/pixel-lint/last` | 标签页渲染的 JSON——与工具返回的是同一份报告。接受 `?sid=<sessionId>`，或必须留在会话工作区内的 `?dir=<路径>`；只对 loopback 客户端、loopback `Host` 和写入时的同源 `Origin` 应答。 |

## 安装

需要 DSH 0.2.2-rc.1 或更新版本。

**在 DSH 中。** **Plugins → Add plugin**，安装标识为 `github:maxisoft-git/dsh-pixel-lint`。插件管理器会把它安装到整个 profile；新会话会自动加载。

**从代码检出安装。** `git clone https://github.com/maxisoft-git/dsh-pixel-lint.git`，然后用 **Plugins → Add plugin** 安装这个绝对目录。

## 使用

1. 把设计稿导出放到工作区，尺寸与将要比较的尺寸一致，例如 390×844 下的 `design/home.png`。
2. 让 agent 比较，或自己调用工具：

```
pixel_validate { "reference": "design/home.png", "capture": { "url": "http://localhost:5173", "width": 390, "height": 844 }, "profile": "strict" }
pixel_validate { "reference": "design/home.png", "implementation": "build/home.png" }
pixel_validate { "reference": "design/home.png", "capture": { "url": "http://localhost:5173", "width": 390, "height": 844 }, "target": { "selector": ".card" }, "fit": true }
```

3. 或者不经过模型回合：

```
/pixels design/home.png build/home.png strict
/pixels
```

不带参数的 `/pixels` 从 `.dsh/pixel-lint/last-args.json` 读取上一次运行的参数并重复它。

4. 在聊天中或右侧边栏查看结果：从侧边栏的添加按钮打开标签页，或在命令菜单中选 `/pixels`。标签页与工具读取同一份 JSON，因此数字不会不一致。

除非 `target` 指定区域，工具比较整张图片。`target.selector` 与 `target.text` 通过 Chrome DevTools Protocol 在活动页面中测量，需要 `capture.url`；`target.rect` 对两张现成图片即可使用；`target.pad` 扩大框但不超出图片。选中的矩形会从两张图片中裁出，因此数字只描述这一区域。

四套配置及其阈值由验证器安装提供，并写入每份报告：

| 配置 | 全局 | 分区 | 文字 | 间距 | 颜色 |
|---|---|---|---|---|---|
| `lenient` | 3.5 % | 2.5 % | 3 px | 2 px | ΔE 4 |
| `portable` | 1.5 % | 1.0 % | 2 px | 1 px | ΔE 2.5 |
| `strict`（默认） | 0.8 % | 0.5 % | 1 px | 1 px | ΔE 1.5 |
| `ultra` | 0.4 % | 0.25 % | 0.5 px | 0.5 px | ΔE 1.0 |

一次运行的事实：`reference` 与 `implementation` 必须是 `.png`、`.jpg`、`.jpeg` 或 `.webp` 文件，大小不超过 64 MB，检查用的 JSON 文件必须位于工作区内；实现页在 device pixel ratio 1 下截图，因此 390 CSS px 仍是 390 px；两张图片尺寸必须相同，不同就是错误，除非设置 `fit`——此时较小的图用白色补齐，较大的图从左上角裁掉，结果会说明发生了什么；`sections`、`colors`、`text`、`spacing` 是额外检查的 JSON 文件；对于 `text` 与 `spacing`，插件只比较你测量的两个数值之间的偏移。

## 配置

插件行里没有配置键。环境变量从 DSH 进程读取：

| 键 | 默认值 | 含义 | 存放位置 |
|---|---|---|---|
| `PIXEL_VALIDATOR_HOME` | `~/.local/share/pixel-validator` | 存放 `validate-visual.sh` 与 `summarize-validation.sh` 的目录 | DSH 进程的环境变量 |
| `DSH_PIXEL_LINT_CHROME` | —（未设置；使用第一个存在的候选路径） | 用于 `capture` 的 Chrome 或 Chromium 可执行文件；设置后会先于候选路径尝试 | DSH 进程的环境变量 |
| `DSH_PIXEL_LINT_VALIDATOR_SHA256` | —（未设置） | 可选固定值：`validate-visual.sh` 与 `summarize-validation.sh` 的 sha256，以逗号分隔；不匹配则拒绝运行 | DSH 进程的环境变量 |
| `profile` | `strict` | 单次运行的严格度配置 | 工具调用或 `/pixels` 参数 |
| `capture.dpr` | `1` | 截图的 device pixel ratio | 工具调用 |

候选路径按顺序为：`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`、`/Applications/Chromium.app/Contents/MacOS/Chromium`、`/usr/bin/google-chrome`、`/usr/bin/chromium`、`/usr/bin/chromium-browser`。`capture` 没有 `chrome` 字段——模型不能选择可执行文件；非标准安装用 `DSH_PIXEL_LINT_CHROME` 指定。

## 数据与网络

插件不向任何地方发送图片或报告；唯一的网络流量是你给出的 `capture.url` 的页面加载。它由本地 Chrome 打开：一个不带内嵌凭据的 `http(s)://` URL，或工作区内本地的 `.html`/`.htm` 文件。其他任何形式——工作区外的 `file://`、`data:`、`chrome:`——都会在浏览器启动前被拒绝。页面若加载远程资源，浏览器就会去请求它们。

比较在本机进行：ImageMagick（`magick`）和 `PIXEL_VALIDATOR_HOME` 下的脚本。Chrome 只在截图时启动，并使用系统临时目录中的一次性配置目录，之后删除，因此它看不到你的 cookie、扩展和浏览历史；按选择器或文字测量 `target` 时启动的是同样的一次性浏览器。

写入磁盘的文件都在 `<workspace>/.dsh/pixel-lint/` 下：

| 文件 | 何时出现 |
|---|---|
| `report.json` | 每次运行——完整验证报告 |
| `last.json` | 每次运行——标签页渲染的内容 |
| `last-args.json` | 每次运行——不带参数的 `/pixels` 重复的参数 |
| `implementation.png` | 带 `capture` 的运行 |
| `implementation-full.png` | 带 `capture` 且在页面中测量 `target` 的运行 |
| `target-reference.png`、`target-implementation.png` | 带 `target` 的运行 |
| `report.json.aligned.png` | 图片尺寸不同且设置 `fit` 的运行 |
| `.gitignore` | 首次运行时写入；内容为 `*`，因此该目录中没有任何文件会被提交 |

关闭方式：停用插件，工具、命令、标签页和路由都会消失。产物会保留，直到删除 `.dsh/pixel-lint/`。

## 安全

[`SECURITY.md`](SECURITY.md) — 如何报告漏洞以及支持哪些版本。
[`SECURITY-AUDIT.md`](SECURITY-AUDIT.md) — 本插件的审计报告：数据流、权限、发现的问题及修复。

路由只响应 loopback 套接字，拒绝外部 `Origin`，不接受请求体，并且只从它自己解析出的工作区目录读取报告。插件不把图片发往任何地方，也不把完整报告 JSON 返回给模型——只有紧凑摘要和路径。

## 要求

- DeepSeek Harness 0.2.2-rc.1 或更新版本。
- Node.js 22.19.0 或更新版本，与 `engines` 声明一致。
- 带 `magick` 命令的 ImageMagick：macOS 上用 `brew install imagemagick`，其他系统用发行版软件包。
- 位于 `~/.local/share/pixel-validator` 或 `PIXEL_VALIDATOR_HOME` 所指目录的 `pixel-validator` 脚本。它们不随本包分发：来自 `jasny/perfect-agent`，该项目没有许可证，因此本包只负责运行它们。
- `capture` 需要 Chrome 或 Chromium；当 `implementation` 是现成图片时不需要。上面的候选路径是 macOS 与 Linux 路径。
- macOS 或 Linux。

## 开发

- `npm test` 运行 `node scripts/smoke.mjs`：真实 Chrome 截图、capture 边界拒绝、确定性相同运行、必须让 `strict` 失败的偏移运行、尺寸不符的拒绝、`fit` 以及工作区存储。在没有 Chrome 或没有校验脚本的机器上，只运行 capture 边界拒绝，其余部分跳过——CI 就是这样运行的。
- `node scripts/smoke-host.mjs` 与 `node scripts/smoke-target.mjs` 覆盖已挂载的插件——工具、各种拒绝、`/pixels`、路由——以及 `target` 的几何；它们直接运行，不由 `npm test` 调用。
- `npm run verify` 检查 manifest、patch 文件、三个 locale 文件，以及必需的 README、LICENSE、CHANGELOG、SECURITY 与 SECURITY-AUDIT 文件。
- 本地链接安装：用 **Plugins → Add plugin** 指向检出目录的绝对路径。没有构建步骤。
- 目录结构：`index.js`（Host：路由、工具、`/pixels`）、`client.js`（Browser：标签页）、`lib/validator.mjs`（验证器与 Chrome 截图）、`lib/cdp.mjs`（用于测量元素的 DevTools Protocol 驱动）、`lib/target.mjs`（区域校验与裁剪）、`lib/report.mjs`（报告摘要与工作区存储）、`cordis.patch.yml`、`locale/`、`scripts/`。

## 许可证

MIT © 2026 maxisoft-git
