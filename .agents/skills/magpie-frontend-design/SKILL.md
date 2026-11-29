---
name: magpie-frontend-design
description: >
  为 Magpie 设计新界面、将现有页面对齐原生样式，或对照截图验收视觉一致性时使用。
  按桌面窗口、菜单栏面板、Web、插件 iframe 或独立官网与文档站选择样式规则、CSS 示例和图例。
  典型任务包括调整 Usage Hub 卡片的间距与字号、统一金额和 token 用量的显示、核对键盘焦点或插件首帧的深浅主题。
  Use when designing a Magpie UI, matching a component to native styles, or reviewing screenshots for visual differences.
  Do NOT use for tasks limited to code quality, backend logic, settings persistence, or data flow.
---

# Magpie 前端风格设计

## 使用方法

1. 确认目标是窗口、菜单栏面板、浏览器、插件 iframe，还是独立站点。环境明确时直接查下表。环境不明时先读第 1 章；涉及 Usage Hub 现有组件时同时定位第 13 章的实现入口。
2. 从第 12 章找与改动对应的验收项，按任务选择下表中的专题。使用表内的数值、单位、例外与示例。CSS 注释和检查清单里的 `R6.5` 表示第 6 章的第 5 条规则，`RA.2` 在附录 A。只读当前任务所需的小节。
3. 交付设计时写明组件、适用环境和可核对的值。审查实现时指出控件位置、实际表现、对应规则及预期结果。需要目视核对时选同页面、同主题、同语言的图片；把已经观察的结果与待验证的场景分别写清。

**适用基线。** 原生应用及官网样式对照 Magpie `33dc51a3d`（2026-11-28）。当目标版本修改主题变量、页面桥或组件时，按新版本核实对应项。将新写法推广为通用规则前，至少核对三个源码用例；不足三处按局部例外处理。

## 按任务选读

| 任务 | 直接读取 |
| --- | --- |
| 首次对照原生用量页；看简中浅色的卡片、图表、指标和单位 | [0 使用方法与图 1](references/00-use.md) |
| 决定一处样式该在窗口、面板、Web、iframe 还是站点生效 | [1 渲染上下文](references/01-contexts.md) |
| 选浅深色、强调色、轮廓和分隔；判断默认主题与提高对比度模式 | [2 颜色与 Token](references/02-color-tokens.md) |
| 改内容列、滚动条补偿、内边距、行高、圆角或细线 | [3 布局与栅格](references/03-layout.md) |
| 选列表卡、KPI 条、图表卡、折叠、空态或加载骨架 | [4 卡片体系](references/04-cards.md) |
| 定文字角色、数字字形、截断、字距，或处理中日文标签 | [5 排版](references/05-typography.md) |
| 显示金额、计数、token、时长、速率、未知值或部分未计价 | [6 数字与计量](references/06-numbers.md) |
| 画状态点、失败叉、箭头、品牌图、徽章，或查符号和空格 | [7 符号与图标](references/07-icons.md) |
| 定义 hover、键盘焦点、禁用、动效及减弱动态效果 | [8 交互状态与动效](references/08-interaction.md) |
| 写按钮、提示、术语、双语数量表达或标点 | [9 文案与语气](references/09-copy.md) |
| 处理 iframe 深色首帧、主题切换、15 个宿主值、CSP 或滚动 | [10 插件页与 iframe](references/10-plugin-iframe.md)；需要核对颜色角色时同时查第 2 章 |
| 做官网、独立文档站或营销页，选站点字阶、内容列、留白及截图 | [11 官网与文档站](references/11-website.md) |
| 在设计前找通过标准，或验收视觉一致性；看深色、英文、面板等图例 | [12 按主题核对与图 2–8](references/12-review.md) |
| 改 Usage Hub 的按钮、主题、模型用量、趋势、热力图、明细或配置页面 | [13 项目样式落点](references/13-usage-hub.md) |
| 查面板专属变量、浮层阴影、对比度实测或插件缺失值 | [附录 A Token 表与测量口径](references/a-token-values.md) |
| 需要具体选择器、声明或可复制的组件骨架 | [附录 B CSS 速查](references/magpie-style.css) |

在附录 B 内按注释选段：A 主题 Token，B 基座与栅格，C 卡片，D 排版，E 数字与单位，F 状态点与徽章，G 表格，H 空态与骨架，I 状态与动效，J 插件 iframe。复制前核对所依赖的变量和所在上下文。

## 常见误用（Gotchas）

- 设计插件主题时，区分首帧的系统偏好和握手后宿主显式选择的主题。面板局部变量也有自己的作用域，查第 10 章后再取值。
- 验收颜色时记录使用的调色板。附录 A 中提高对比度模式的门槛和默认色板的实测值适用于不同条件。
- 评审金额和计数时，至少区分已计价的零、未知与缺价。先按第 6 章确定显示位置和格式，再核对图例。
- 同一组件还涉及 HTML、CSS 或 JavaScript 实现规范时，项目内可配合 `magpie-frontend-code-style`。页面读取、保存或恢复行为归 `magpie-frontend-development`。
