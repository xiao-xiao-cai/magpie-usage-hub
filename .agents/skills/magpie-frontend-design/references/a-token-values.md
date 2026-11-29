# A Token 全表与对比度实测

需要查具体值、排查面板轮廓消失或验证无障碍声明时，按变量作用域和当前调色板查表。

## A.1 面板局部变量

在 `:root[data-theme="light"] body.panel`、`:root[data-theme="dark"] body.panel` 和两种 `prefers-color-scheme` 分支核对表中声明。离开面板时，未提供兜底的 `--card-edge` 会使对应 `box-shadow` 在计算时无效，轮廓消失。

| token | 浅色面板 | 深色面板 | 用途 |
| --- | --- | --- | --- |
| `--card-edge` | `0 0 0 1px rgba(0,0,0,.05), 0 1px 2px rgba(0,0,0,.04)` | `inset 0 0 0 1px rgba(255,255,255,.06)` | 面板卡片描边环 + 1px 落下 |
| `--pill-line` | `rgba(0,0,0,.12)` | `rgba(255,255,255,.11)` | 胶囊描边 |
| `--pill-shadow` | `0 1px 1px rgba(0,0,0,.06)` | `0 1px 2px rgba(0,0,0,.28)` | 胶囊落下 |
| `--panel-tint` | `color-mix(in srgb, var(--bg) 93%, transparent)` | 同（Linux 退化为纯 `--bg`） | 面板渐变底 |
| `--skel` / `--skel-hi` | `#eeeef2` / `#e2e2e8` | 未定义，回落 `--pill` | 骨架渐变两端 |

## A.2 全局定义、面板继承的变量

| token | 浅色 | 深色 | 说明 |
| --- | --- | --- | --- |
| `--sel` | `#ecebfb` | `#33345a` | 选中行；面板不改 |
| `--pop-bg` | `rgba(255,255,255,.94)` | `rgba(38,38,43,.96)` | 菜单/浮层底 |
| `--shadow` | `0 16px 44px rgba(20,22,30,.16), 0 2px 8px rgba(20,22,30,.06), 0 0 0 .5px rgba(20,22,30,.1)` | `0 16px 44px rgba(0,0,0,.55), 0 2px 8px rgba(0,0,0,.3), 0 0 0 .5px rgba(255,255,255,.1)` | 弹层；灰调带蓝，不是纯黑 |

**RA.1** 浮层阴影的最后一层 `0 0 0 .5px` 用于描边；核对在纯色背景上仍能分辨边缘（R3.8）。

## A.3 对比度契约与实测值

提高对比度时，使用 `contrast.css` 中的文字及边线和 `app.css` 中的表面色一起计算比值。核对下表各项，并测试实际使用的前景背景组合。

| 组 | 门槛 | 面 |
| --- | --- | --- |
| `--fg` `--fg-2` `--muted` `--faint` `--ctl-fg` `--accent` | ≥4.5:1 | bg / card / card-2 / pill / panel bg / panel card / panel pill / pill-hover / sel |
| `--line` | ≥3:1 | 上述 9 面中的 7 面 |
| `--line-2` | ≥1.5:1（且强于 `app.css` 原值） | card |
| `pill-hover` / `sel` | 离 card 强于原值 | card |

默认浅色的实测范围为 `--muted` 3.03–3.66:1、`--faint` 1.61–1.95:1、`--line` 1.13–1.28:1。用这些数值说明实测结果时，标明主题与表面。

**RA.2** 默认调色板中 `--fg`、`--fg-2` 与 `--accent` 有可达到阈值的组合，不能据此断言整个主题满足 WCAG AA。关键信息遵循 R2.8；需要交付无障碍主题时，启用提高对比度或调整整套对应色，并重新测量。

## A.4 插件需自带的六项值

`card-2`、`pill`、`pill-hover`、`line-2`、`ctl-fg`、`sel` 均为宿主内部值。需要字面值时，在入口选“插件页与 iframe”，查 R10.5 的浅/深色表。

实现样式时按入口索引选附录 B 的 CSS 分区，注释中的编号对应上述规则。升级视觉基线时，若上游 `app.css` 的 token、`pluginpages.js` 的 `TOKENS` 或站点的根变量变化，联动核对第 2 章、10.2、11.1 与附录 A，再运行第 12 章相关检查。
