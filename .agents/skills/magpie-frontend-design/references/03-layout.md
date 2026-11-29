# 3 布局与栅格

调整内容列、节奏、控件尺寸、边线或圆角时，先按环境选布局约束。

## 3.1 内容列

**R3.1** 窗口内容列居中，最大宽 1200px（2 × 600）。窄视口两侧留 16px，右侧扣除 `--bar` 的滚动条补偿；原生 `.view` 使用 `overflow-y: scroll`。

```css
body.window .view:is(#view-agents, #view-settings) {
  padding-left: max(16px, calc(50% - 600px));
  padding-right: max(0px, calc(max(16px, calc(50% - 600px)) - var(--bar, 0px)));
}
```

**R3.2** 此公式仅作用于 `:is()` 列出的 12 个页面 ID。新视图需要相同列宽时，显式加入选择器。

## 3.2 不同视图的内边距

| 上下文 | 上 | 下 | 左右 |
| --- | --- | --- | --- |
| `body.window .view` | 2px | 8px | 16px + 内容列公式 |
| `body.panel .view`、`body.web .view` | 0 | 4px | 12px |
| `body.panel .view` | 2px | — | 继承 |
| `.view.plugin-page` | 0 | 0 | 0（插件自管） |

## 3.3 行、控件与卡片的间距

**R3.3** 横向 gap 优先从已有刻度取。基线中 6px、8px、4px、2px、10px、3px、5px、7px 分别出现 122、121、85、46、43、41、29、22 次，约占 567 处 gap 的 90%。避免随意引入 11px 或 13px；已有卡片行的 12px 见下表。

**R3.4** 卡与卡、页头与首卡以及图表卡上缘保持 8px 间距。

**R3.5** 胶囊横向 padding 取 6、8 或 9px，垂直方向靠 `min-height` 撑开。不要从卡片行反推通用 padding：基线 471 条声明有 213 种值，`0 8px`、`0 6px`、`0 9px` 分别出现 32、27、20 次。

| 元素 | 内边距 | 高度 |
| --- | --- | --- |
| `.row`（窗口） | `7px 12px 7px 14px`，gap 12 | `min-height: 48px` |
| `.row`（面板） | `5px 9px 5px 11px`，gap 9 | `min-height: 40px` |
| `.row.pref` | `12px 12px 12px 14px`，gap 14 | — |
| `.editor` 体 | `16px 18px 14px`，gap `10px 14px` | — |

**R3.6** 窗口行保持左 14px、右 12px，面板行保持左 11px、右 9px，使文字与图标列对齐。

## 3.4 尺寸与宽度约束

| 元素 | 约束 |
| --- | --- |
| 主窗最小 | 560×420 CSS px（随缩放放大） |
| 面板 | 宽 440；高 `min(560, room, max(220, page))` |
| 图标 `.row .ic` | 18×18（面板）/ 22×22（窗口） |
| 段控 `.seg button` | 24px 高 |
| 顶栏 `.top` | 46px（同时是 `--grip-h` 默认值） |
| 浮动菜单 `.pop` | 320×340，圆角 11；行菜单最小 176 |
| 侧栏 | 212px；<859px 时 184px |
| 对话框 | 600px；`.wide` 880px；`.roomy` `min(max(600px, 56vw), 880px, 100%)` |
| 对话框内边距 | 横向 24px；上 46px（面板态 `16px 12px`） |

## 3.5 圆角按元素角色取值

| 圆角 | 用在 |
| --- | --- |
| 14px | 对话框、原生确认框、专用浮层 |
| 12px | 主卡片：`.list`、`.stats`、`.chart`、`.led-strip` |
| 11px | `.pop` 浮层、`.pq-card`、状态胶囊 |
| 10px | 面板内卡片、安装行 |
| 8px | 卡片内的块：`.subscription-acct`、`.quota-all` |
| 7px | 输入框、菜单项、小按钮 |
| 6px | 段控、文字按钮、导航项 |
| 5px | 小徽章、骨架块、命令行 |
| 4px | 微型件、焦点环 |
| 2px | 细条：配额轨道、占比条 |
| 999px / 50% | 胶囊 / 头像与圆点 |

**R3.7** 先量控件高度，再从表中取档。24px 控件用 6–7px，卡片取 10–12px，浮层取 11–14px；胶囊 999px 与圆形 50% 单列处理。

## 3.6 1px 线的五种写法

| 写法 | 次数 | 用途 |
| --- | --- | --- |
| `border: 1px solid var(--line)` | 150 | 外轮廓：卡片、输入框、浮层 |
| `border-top: 1px solid var(--line-2)` | 53 | 行分隔 `.row + .row` |
| `border: 1px solid var(--line-2)` | 14 | 嵌套层轮廓（卡内卡） |
| `box-shadow: 0 0 0 1px var(--line)` | 30 | 浮起面描边、徽章、拖拽行 |
| `box-shadow: 0 0 0 .5px` / `1.5px` | 14 / 7 | 半像素环 / 圆点色块 |

**R3.8** 半像素环用 `box-shadow` 绘制，避免 `.5px` 边框在 DPR=1 屏幕上消失。

**R3.9** 指标条让 `background: var(--line)` 从 1px 的 grid gap 透出。列表卡用 `overflow: hidden` 裁切首尾行的圆角。
