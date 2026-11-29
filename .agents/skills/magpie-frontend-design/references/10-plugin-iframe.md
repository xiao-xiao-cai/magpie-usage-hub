# 10 插件页与 iframe

设计插件主题、首帧、滚动区或获取页面数据时，先识别静态入口与 Web 页面服务，再按各自的主题桥和 CSP 确认可用能力。

## 10.1 静态入口与 Web 页面服务

| 层 | 事实 |
| --- | --- |
| 沙箱 | `sandbox="allow-scripts"`、`referrerpolicy="no-referrer"`、`allow=""` |
| 静态入口 | `default-src 'none'`，按 CSP 放开自身脚本、内联样式、字体与图片。桌面端的中心设置回退页也走此入口。 |
| Web 页面服务 | 宿主把 `/_magpie/service/` 转发到 Bun 的回环端口，对响应追加 `sandbox allow-scripts; frame-ancestors 'self'`，并替换连接策略里的 `self`。 |
| 主题 | 宿主 `postMessage` 发送 15 个主题值。静态入口由 `pagebridge.js` 写入，Usage Hub 的 Web 服务页由 `ui/host.js` 写入。 |

**R10.1** 为插件文档定义自己的字体、圆角、空态与控件细节。静态入口可获得 `:where()` 基线，Web 页面服务自行加载样式。

**R10.2** 桥从 `documentElement` 读取变量。`body.panel` 的局部覆盖（`--bg #f2f2f5`、`--card #ffffff`、`--pill #ffffff`）不会传入 iframe；插件在面板中仍接收窗口主题值。

## 10.2 主题桥的 15 个值与本地兜底

| token | 浅色 | 深色 | 用途 |
| --- | --- | --- | --- |
| `--magpie-bg` | `#f4f4f6` | `#1a1a1e` | 页底 / 画布 |
| `--magpie-card` | `#ffffff` | `#232327` | 卡片、控件底 |
| `--magpie-fg` | `#1c1c21` | `#ededf1` | 主文、KPI 数值 |
| `--magpie-fg-2` | `#4b4b53` | `#b9b9c1` | 次文、标签 |
| `--magpie-muted` | `#85858d` | `#9c9ca6` | 辅助说明 |
| `--magpie-faint` | `#b9b9c2` | `#90909a` | 最弱：轴刻度、峰值 |
| `--magpie-line` | `#e3e3e8` | `#333339` | 外框、分隔。提高对比度的要求见 §2.5。 |
| `--magpie-accent` | `#4f46e5` | `#a5b4fc` | 强调、图表主色 |
| `--magpie-accent-soft` | `#eeedfd` | `#2b2c47` | 强调底、选中行 |
| `--magpie-accent-fg` | `#ffffff` | `#14142a` | 强调块上的文字 |
| `--magpie-green` | `#189a58` | `#6fd99b` | 成功、正常 |
| `--magpie-red` | `#d64545` | `#f28b82` | 失败、错误 |
| `--magpie-amber` | `#b45309` | `#f2b544` | 警告、进行中 |
| `--magpie-font` | 系统 UI 栈 | 同 | 正文字体 |
| `--magpie-code` | 等宽栈 | 同 | 代码、ID |

**R10.3** 从 `--magpie-*` 读取宿主主题。可集中映射到 `--bg` 等本地变量，为宿主未提供的值保留当前主题兜底。

**R10.4** 强调块始终配对使用 `--magpie-accent`、`--magpie-accent-fg`。深色实际是浅紫 `#a5b4fc` 配近黑 `#14142a`；固定白字会丢失对比度。

**R10.5** 为以下六项自备浅色与深色值，分别试验两种主题。

| 缺失值 | 浅色 | 深色 | 用途 |
| --- | --- | --- | --- |
| `card-2` | `#f9f9fb` | `#1f1f23` | 卡内嵌块、表头 |
| `pill` | `#f1f1f4` | `#2d2d33` | 胶囊底、hover 底 |
| `pill-hover` | `#e9e9ee` | `#36363d` | 胶囊 hover |
| `line-2` | `#ececf0` | `#2c2c32` | 同色面上的分隔 |
| `ctl-fg` | `#63636b` | `#a1a1aa` | 控件文字 |
| `sel` | `#ecebfb` | `#33345a` | 选中行 |

**R10.6** 桥只传 `green`、`red`、`amber` 纯色。原生淡底 `--green-soft #e4f6ec`、`--red-soft #fbe9e9`、`--amber-soft #fbf0df` 均不在桥内。插件需要语义淡底时可用 `color-mix(in oklab, var(--magpie-red) 12%, transparent)` 由相应宿主色派生。

**R10.7** `--magpie-font`、`--magpie-code` 可能为空。桥处理时跳过或移除空值，样式为两种字体各备完整栈。例如 `var(--magpie-font, -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif)`。

## 10.3 静态入口的 CSP

| 能力 | 可用 | 后果 |
| --- | --- | --- |
| `fetch` / XHR / WebSocket | ✗ `connect-src 'none'` | 数据只能构建时内联，或由宿主经 `postMessage` 传入 |
| CDN 字体 / 图标 / 图片 | ✗ `font-src` 仅自身 | 只能用系统字体 + 内联 SVG + `data:` |
| 嵌套 iframe | ✗ `frame-src 'none'` | 不能引入第三方面板 |
| Web Worker | ✗ `worker-src 'none'` | 大计算要拆帧，不能丢给 worker |
| 表单提交 | ✗ `form-action 'none'` | 所有动作走 JS，不写 `<form action>` |
| 内联 `<style>` | ✓ `style-src 'unsafe-inline'` | 样式可以写在页面里 |
| 自身脚本 | ✓ | 脚本必须是同源文件，不是 `eval` |

**R10.8** 静态入口走宿主桥获取数据；Web 服务页按代理、沙箱、查询授权及自身 CSP 请求相对 API，如 `../api/usage`。按实际入口核对网络能力。

## 10.4 首帧与主题时序

`hello` 握手后才会收到显式主题。此前，静态入口先应用桥的 `:where()` 基线，Web 服务页加载自己的样式，两者都可跟随系统偏好。

**R10.9** 声明文档支持的配色；共享 CSS 为无宿主值的首帧提供背景、文字与 `color-scheme`。显式浅色必须可覆盖系统深色。

```html
<meta name="color-scheme" content="light dark">
<style>
  :root { --frame-bg: #f4f4f6; --frame-fg: #1c1c21; color-scheme: light only; }
  :root[data-theme="dark"] { --frame-bg: #1a1a1e; --frame-fg: #ededf1; color-scheme: dark; }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme]) { --frame-bg: #1a1a1e; --frame-fg: #ededf1; color-scheme: dark; }
  }
  html { background: var(--magpie-bg, var(--frame-bg)); color: var(--magpie-fg, var(--frame-fg)); }
</style>
```

**R10.10** 主题切换在原页生效。宿主 `MutationObserver` 观察 `data-theme`、`lang`、`class`、`style`，向已握手的帧广播 `theme`。DOM 用变量，canvas 或用 `getComputedStyle` 取色的图表在系统偏好或宿主主题值变化时重新取色、重绘。

**R10.11** `paint()` 后主题仍可能变化，避免永久缓存第一次读取的 token。验收时在同一页面来回切换主题。

## 10.5 高度、滚动与超时

**R10.12** 按内容设置 iframe 高度。普通页帧最小 240px，面板帧从 48px 起，按 `clamp(0, ceil(h), 2400)` 处理；避免用 `height: 100vh` 将宿主视口当成内容高度。

**R10.13** `.view.plugin-page` 的 padding 为 0，宿主不提供 `.holds` 的 `overscroll-behavior-y: contain`。长内容由插件提供 `overflow: auto` 容器。

**R10.14** `HELLO_MS = 10e3`、`IDLE_MS = 10 * 60e3`。在 10 秒内及时握手，拆开首帧的长同步计算；空闲 600 秒后帧可能已释放。

## 10.6 零特异性基础样式

检查静态入口时可用这些基础值定位覆盖：`html 13px/1.45`，body padding `20px 24px`，h1 20px、h2 15px、h3/h4 13px/600/`-.01em`。按钮圆角 6px、padding `3px 10px`，输入框圆角 6px、padding `4px 8px`，pre 圆角 8px、padding `8px 10px`，th/td 用 `6px 8px` 和 1px 底线。`:focus-visible` 的轮廓 2px，offset 1px。

**R10.15** 桥注入的 `:where()` 表特异性为零；插件需要原生卡片或对应字号时，按第 4、5 章显式定义组件。
