# 4 卡片体系

选择行列表、KPI、图表或额度卡，以及处理加载或空数据时，按数据形态选卡，再核对所在环境的边缘处理。

## 4.1 窗口描边与面板描边环

| 路线 | 写法 | 用在 |
| --- | --- | --- |
| 边框 | `background: var(--card); border: 1px solid var(--line); border-radius: 12px` | `.list`、`.stats`、`.chart`、`.subscription-card`、`.sess-card` |
| 投影环 | `border: 0; border-radius: 10–11px; box-shadow: var(--card-edge)` | 仅 `body.panel` 内的卡片 |

**R4.1** 应用普通卡用底色和 1px 轮廓区分层次。只有面板卡用 `--card-edge` 的描边环，可带 1px 落影。

**R4.2** 第二层内容用行分隔，或在 `.subscription-acct` 一类的内嵌块上使用同色系底、1px `--line-2` 内框和 8px 圆角。

## 4.2 列表卡、指标条与专用卡

对照图 1 的“三张余额卡、KPI 条、图表卡”顺序与 8px 间距。列表卡处理多条同构记录：

```html
<div class="list">
  <div class="row">
    <svg class="ic">…</svg>
    <div class="who"><div class="name">Kimi</div><div class="sub">最近 2 分钟</div></div>
    <div class="num"><b>1.2M</b><small>token</small></div>
  </div>
</div>
```

```css
.list { background: var(--card); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; flex: none; }
.row { display: flex; align-items: center; gap: 12px; min-height: 48px; padding: 7px 12px 7px 14px; }
.row + .row { border-top: 1px solid var(--line-2); }
```

**R4.3** 窗口列表只用 `--line-2` 分隔相邻行。面板行 hover 可铺 `--pill`；行底保持同色，不做斑马纹。

四个并列当期值用 `.stats` 的四格网格，会话页的六个指标可用 `.six`：

```css
.stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 1px;
         background: var(--line); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
.kpi { background: var(--card); padding: 12px 14px 11px; display: flex; flex-direction: column; }
```

**R4.4** 每格依次放数值（20px/600）、大写标签（11px/600）、补充说明（11px muted），标签保持纯文字。

**R4.5** 原生指标条缩到 520px 仍保持四列。设计需要切两列时要显式定义 `@media` 规则；评审时分别核对基线和项目自身的断点。

柱图卡的 `.bars` 高 72px，gap 3px，底线 1px `--line-2`。每柱 `flex: 1 1 0`，最小宽 2px，圆角 `3px 3px 0 0`。柱身用 `--accent` 和 `.38` 透明度，柱帽用不透明的同色。

**R4.6** 峰值放在图表右上角，10.5px、`--faint`、tabular-nums；x 轴用 11px `--muted`，只标首、中、尾三个日期。

单账号额度用 `.subscription-card`，圆角 10px，padding `10px 12px 11px`。头部是品牌图与 12.5px/600 名称，账号块用 `--card-2` 和 8px 圆角。浅色白卡上 muted 约 3.7:1，此处局部让 `--muted` 取 `--ctl-fg`。

**R4.7** 金额与左侧标签在同一基线，右对齐、tabular-nums，符号紧贴金额，例如 `¥86.40`、`$23.75`。

440px 面板的 `.pq-card`、`.pu-card`、`.pu-tot` 用 `--card-edge`、11px 圆角，按内容取 `10px 12px` 或 `8px 10px 6px` 内边距。低频设置用 `.adv-fold` 收起，`summary` 为 12px `--fg-2`，10×10 mask 箭头以 `transform .2s var(--ease-out)` 旋转 90°。

## 4.3 按数据形态选卡

| 需求 | 用它 | 圆角 / 描边 |
| --- | --- | --- |
| 多条同构行（供应商、来源、会话） | `.list > .row` | 12 / 1px `--line` |
| 4–6 个当期数字 | `.stats > .kpi` | 12 / 1px `--line` + 1px 缝 |
| 时间序列柱图 | `.chart` | 12 / 1px `--line` |
| 单账号额度集合 | `.subscription-card` | 10 / 1px `--line` |
| 一维度一卡（可比） | `.sess-card`、`.wide` 跨列 | 12 / 1px `--line` |
| 面板内配额/总量 | `.pq-card`、`.pu-tot` | 11 / `--card-edge` |
| 次要设置折叠 | `.adv-fold` | 4 / 无边框 |
| 空列表 / 空指标 | `.empty-state` / `.stats.empty > .none` | — / 12 |
| 加载中 | 真卡类 + `.skeleton-card` | 随宿主 |

**R4.8** 优先把多条同构对象放入列表，再考虑将 4–6 个并列指标放入一条 KPI。其余按实体或用途组织单卡，避免将每个数字独立装卡。

## 4.4 空态与加载

```css
.empty-state { padding: 36px 20px; text-align: center; color: var(--muted); }
.empty-state b { display: block; color: var(--fg); font-weight: 500; margin-bottom: 4px; }
```

**R4.9** 空态使用两行。先用 `--fg`/500 写结论，再用 `--muted`/400 写能执行的一步；留出空白，避免插画或成排按钮干扰指引。

**R4.10** 把骨架类加到真实卡片，如 `class="subscription-card skeleton-card"`。KPI 用 `.kpi.loading-kpi`，最小高 67px，载入前后核对高度一致。
