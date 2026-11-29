# 5 排版

选择字号、字重、截断方式或中文字体时，先按以下角色表定位。

## 5.1 基座与六档字号

原生窗口基座为 `13px/1.4`，字体栈为 `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif`。代码使用 `ui-monospace, "SF Mono", Menlo, Consolas, monospace`，字号 11.5px。Web 基座的例外见 1.2。

**R5.1** 正文从 13 / 12.5 / 11.5 / 11 / 10.5 / 9.5px 六档选。弹层、面板及插件标题可用 15–16px，20px 及以上用于数值。不要为一般文字新增 12.25px、13.5px 等中间档。

## 5.2 文字角色表

| 角色 | 字号/字重 · 行高 · 字距 · 色 | 截断 |
| --- | --- | --- |
| 弹层标题 | 16/400 · 1.4 · 0 · `--fg` | `anywhere` |
| 面板/推荐区标题 | 15/650 · 1.4 · `-.01em` · `--fg` | — |
| 卡片标题 | 12.5/600 · 1.4 · 0 · `--fg` | — |
| 行主文 | 13/500 · 1.4 · `-.005em` · `--fg` | nowrap + ellipsis |
| 行副文 | 11.5/400 · 1.4 · 0 · `--muted` | nowrap + ellipsis |
| 区块标题 | 11/600 · 1.4 · `.05em` · uppercase · `--muted` | 不换行 |
| 指标值 | 20/600 · 1.15 · `-.01em` · tabular · `--fg` | nowrap + ellipsis |
| 指标标签 | 11/600 · 1.4 · `.05em` · uppercase · `--muted` | nowrap |
| 指标注 | 11/400 · 1.4 · 0 · `--muted` | nowrap + ellipsis |
| 表头 | 10.5/600 · 1.4 · `.04em` · uppercase · `--muted` | nowrap |
| 徽章 | 9.5/600 · 1.4 · `.04em` · uppercase · `--amber` | 单行 |
| 行内代码 | 11.5/400 · 1.4 · `var(--code)` | 随容器 |
| 长文 | 12.5/400 · 1.6 · `--fg-2` | `overflow-wrap: anywhere` |
| 巨型数值 | 38/600 · 1 · `-.035em` · tabular | nowrap |

## 5.3 字距与字号

| 意图 | 取值 | 场景 |
| --- | --- | --- |
| 大字收紧 | `-.005` / `-.01` / `-.02` / `-.035em` | 20px 以上数值与标题；字号越大越紧 |
| 正文默认 | `0` | 13px 及以下正文 |
| 小字放开 | `.02` / `.04` / `.05em` | 大写小标签 `.05em`、表头与徽章 `.04em`、中文复位 `.02em` |

**R5.2** 13px 行主文的 `-.005em` 是局部例外，14–20px 的标题或数值用 `-.01em`，38px 及以上大数可用 `-.035em`。小标签按表内正字距；避免引入 `.08em`。

## 5.4 字重

正文用 400，行主文用 500，标签与卡片标题用 600。650 限于面板与插件的两处大标题。

**R5.3** 中文系统字在 700 以上会变粗，新增组件按角色选取已有字重。

## 5.5 截断与换行

**R5.4** 单行截断共用 `white-space: nowrap; overflow: hidden; text-overflow: ellipsis;`，同时给可收缩的 flex 子项 `min-width: 0`。

**R5.5** 多行内容默认最多两行；插件摘要、会话步骤可以三行。组合使用 `display: -webkit-box`、`-webkit-box-orient: vertical`、`-webkit-line-clamp: N` 与 `overflow: hidden`。

**R5.6** 长文、不可断词用 `overflow-wrap: anywhere`。`word-break: break-all` 是 `.pin-fp` 的特例；普通组件使用自然折行，不加 `hyphens`。

## 5.6 标题与数值层级

视觉层级最多三级，L1 为 15–16px、L2 为 12.5–13px、L3 为 11px 大写。9.5–10.5px 用于徽章和表头；用文字角色类控制外观。

**R5.7** 应用视图以 12.5px 顶部段控或 13.5px/600 面包屑标识页面，正文从首张卡片或区块标签开始，避免再占一行大标题。

## 5.7 中文适配

**R5.8** 在 Windows 显式配置 `--font` 与 `--code` 的完整栈，中文 UI 字体指定 `Microsoft YaHei UI`。中文 Windows 的泛型 monospace 可能落入 SimSun。

**R5.9** 中日文上下文标签 `.ctx-k`、`.ctx-sub` 用 `.02em` 替代大写标签的 `.05em`，选择器匹配 `:root[lang="zh"]` 或 `:root[lang="ja"]`。普通 `.label` 的基线仍为 `.05em`；同角色的标签保持一致。
