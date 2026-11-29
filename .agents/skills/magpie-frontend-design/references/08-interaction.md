# 8 交互状态与动效

处理焦点、悬停、选中、按下、加载、键盘操作或减弱动效时，先列出用户能进入的状态。

## 8.1 键盘焦点

```css
button:focus-visible, [tabindex]:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
```

| 变体 | 写法 | 场景 |
| --- | --- | --- |
| 环替描边 | `inset 0 0 0 1px var(--accent), 0 0 0 2px var(--accent-soft)` | 行内可编辑格、徽标 |
| 软环 | `0 0 0 3px var(--accent-soft)` | 滑块、开关 |
| 插件页软环 | `0 0 0 3px color-mix(in srgb, var(--accent) 28%, transparent)` | 插件 iframe 内 |

**R8.1** 对悬停后才显示的更多、复制等动作，在 `:focus-visible` 恢复 `opacity: 1; pointer-events: auto`。用 Tab 验证控件能显现并操作。

**R8.2** 将 `:focus-visible` 规则与普通选择器列表分开。Safari 15.4 之前会丢弃含不支持伪类的整条选择器列表。

## 8.2 状态矩阵

| 状态 | 视觉改动 | 时长/缓动 |
| --- | --- | --- |
| 行 hover | 底转 `--card-2` 或 `--pill`，同时显出右侧动作 | 无过渡（底色）+ `.12s` |
| 磁贴 hover | 底转 `--pill` | `background .12s` |
| 选中 | 底 `--sel`，文字转 `--fg` | 滑块 `transform 220ms var(--ease-out)` |
| 按下 | `scale(.96)`（图标按钮 `.9`、轨道项 `.94`、色块 `.92`） | `.16s var(--ease)` |
| 禁用 | `opacity` 降到 .35–.6（7 档，无统一 token）；关键按钮改 `--faint` + `cursor: default` | — |
| 加载 | 骨架条渐变扫光 | `skeleton-shift 1.4s ease-in-out infinite` |
| 错误 | `.plugin-panel-broke` 胶囊：12.5px/500、`3px 10px`、胶囊圆角、`color-mix(currentColor 16%, --bg)` 底 + 30% 内环 | 仅状态色 `.2s` |
| 空态 | 见 §4.4 | — |

**R8.3** 禁用时采用单一降级手段；普通按钮降低不透明度，关键按钮也可用弱色与默认指针。避免同时降低文字和背景的辨识度。

## 8.3 时长与缓动

| 值 | 次数 | 用途 |
| --- | --- | --- |
| `.15s` | 61 | 手柄、胶囊、边框色 |
| `.12s` | 45 | 磁贴、列表底色 |
| `.2s` | 17 | 常规位移、箭头旋转 |
| `.22s` | 14 | 图标位移（`cubic-bezier(.23,1,.32,1)`） |
| `.18s` / `.16s` | 10 / 9 | 次级 / **基线** |
| `.26s` / `.28s` | 8 / 5 | 行展开、较大位移 |

常规反馈用 `--ease: cubic-bezier(.2,.8,.2,1)`，收尾明显的位移或展开用 `--ease-out: cubic-bezier(.23,1,.32,1)`。页面进场 `view-in .24s var(--ease)` 配合 `translateY(5px)`；新增行从 `max-width: 0` 开始，使用 `update-in .3s var(--ease-out)`。

**R8.4** 过渡显式列出属性。布局尺寸和需要立即读出的跳变数值避免套用 `transition: all`。

## 8.4 减弱动态效果

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
  :where(*), :where(*)::before, :where(*)::after { transition-property: none; }
  .skeleton, .sk-bird .wing { animation: none !important; }
}
```

**R8.5** 在当前文档的共享样式中处理 `prefers-reduced-motion`。已有全局覆盖时，只为无动画会丢失语义的控件增加例外，如 spinner 改静态图标、视图或浮层改淡入。独立 iframe 要检查自己的样式表。

**R8.6** 核对减弱动效时也切一次主题。`html.theming *` 的 `.25s !important` 可能以更高特异性盖过 `.01ms !important`；在兜底块中覆盖对应选择器。

## 8.5 键盘与文本选择

折叠、菜单、对话框用 Tab 可进入，Esc 可退出；对话框打开时将焦点限制在内。原生应用外壳整体 `user-select: none`，正文通过 `:where()` 放开文本选择；复刻时实际试选一段正文。
