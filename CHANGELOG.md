# Changelog

## Unreleased

## 2.2.0 - 2026-12-11

### 🌐 English

#### 🐛 Fixes

- Start the source page service earlier during background initialization. Keep source configuration available while the worker waits for the previous instance, preserve enrollment drafts, and restore enrollment actions automatically when the saved settings take effect.
- Use a shared role selection and settings flow in Magpie Web and the desktop client. Keep navigation within the page service during role changes and wait for the background worker to apply the saved revision, resolving the desktop connection error when returning from source setup.

### 🌐 简体中文

#### 🐛 修复

- 提前启动来源页面服务，后台等待上一宿主交接时仍可打开来源配置。保留接入码草稿，配置生效后自动恢复接入操作。
- 统一 Magpie Web 和客户端的角色选择及配置流程，切换角色时在页面服务内完成导航，并等待后台采用已保存的配置，修复客户端从来源配置返回角色选择时的连接错误。

## 2.1.1 - 2026-12-11

### 🌐 English

#### 🐛 Fixes

- Allow plugin pages to load when accessing Magpie Web over LAN HTTP.
- Use a consistent initialization result for the dashboard and configuration pages. Explain unavailable access sessions and host timeouts, and keep a timed-out initialization stopped until the page is reopened.

### 🌐 简体中文

#### 🐛 修复

- 支持通过局域网 HTTP 地址访问 Magpie Web 时正常打开插件页面。
- 统一看板和配置页的初始化状态，访问会话不可用或宿主响应超时时显示相应提示，超时后可重新打开页面进行初始化。

## 2.1.0 - 2026-12-10

### 🌐 English

#### 🚀 Features

- Display native Magpie session titles in session rankings and recent sessions. Sources sync titles and renames according to existing session-reading permissions and automatically backfill titles for historical sessions.

#### ✨ Improvements

- Open Hub settings by default. Save settings manually, review the listener status after settings take effect, and continue to Source management. When leaving settings with unsaved changes, choose to save, discard, or keep editing. The plugin checks the listener status before adding a remote device.
- Display the current device role and a role-change action in a dedicated device card at the bottom of Hub settings.
- Add a setup guide at the bottom of Hub settings covering listener configuration, allowed private networks, device enrollment after saving, and single-device collection.
- Align request trend sparklines to the right in overview device cards, with responsive dimensions and a maximum height of 52px.

#### 🐛 Fixes

- Display public agent names and icons using Magpie's native agent registry, including agents such as WorkBuddy and Orca on remote devices. Adapt icons to light and dark themes.
- Render smooth usage trends in the Requests view following Magpie's native charts. Show translucent areas for grouped token, cost, request, and traffic data, and dashed overall lines for output speed and time to first token.
- Open hub and source plugin pages through the Magpie host, returning an access-denied message for direct requests to the page service address.
- Delay loading indicators by 200 milliseconds across the usage dashboard, Hub settings, Source management, Diagnostics, and source configuration. Display fast responses immediately and preserve existing content and drafts while refreshing to reduce flicker and layout shifts.

#### 📦 Compatibility & Upgrade Notes

- Upgrading from 2.0.0 automatically migrates the existing usage databases and preserves historical statistics and enrollment settings. Hubs and sources can be upgraded separately. Session titles start syncing when both support protocol 3. Titles may include a summary of the first user message, so configure session-reading permissions in Magpie on each device as needed.
- New versions are published under npm's `latest` tag and can be discovered by Magpie's update checker. Users who previously installed with `@preview` can switch to the default update channel using the installation command in the README.

### 🌐 简体中文

#### 🚀 新增

- 会话排行和最近会话显示 Magpie 原生标题。来源按已有会话读取授权同步标题及改名，自动补齐历史会话标题。

#### ✨ 改进

- 配置默认打开中心设置。统一手动保存，配置生效后可核对监听状态并前往来源管理。离开有草稿的设置时可选择保存、放弃修改或继续编辑。添加远端设备前会检查上报监听状态。
- 中心设置底部的设备卡片显示当前角色，并提供更改角色的入口。
- 中心设置页底部提供配置教程，说明中心监听、允许的私网范围、保存后接入设备及单机采集的操作。
- 概览设备卡片的请求趋势折线图靠右对齐，宽高自适应，最大高度为 52px。

#### 🐛 修复

- 按 Magpie 原生 Agent 注册表显示公开 Agent 的名称和图标，支持 WorkBuddy、Orca 等远端设备的 Agent，并适配浅色和深色主题。
- 请求页的用量趋势采用与 Magpie 原生一致的平滑曲线。token、费用、请求数和流量按分组绘制半透明面积，速度与首字耗时用虚线标记总体值。
- 中心和来源的插件页面统一通过 Magpie 宿主打开，直接访问页面服务地址时返回访问拒绝提示。
- 用量看板、中心设置、来源管理、运行诊断和来源配置统一延迟 200 毫秒显示加载反馈。快速读取直接展示结果，刷新期间保留已有内容和编辑草稿，减少页面闪动与布局跳动。

#### 📦 兼容性与升级注意事项

- 从 2.0.0 升级时，现有用量库自动增量迁移，保留历史统计和接入配置。中心和来源可分别升级，两端均支持协议 3 后开始同步会话标题。标题可能包含首条用户消息的摘要，请按需设置各设备的 Magpie 会话读取授权。
- 新版本发布到 npm 的 `latest` 标签，Magpie 检查更新时可以发现新版本。此前用 `@preview` 安装的用户可按 README 中的安装命令切换到默认更新渠道。

## 2.0.0 - 2026-12-08

### 🌐 English

#### 📦 Compatibility & Upgrade Notes

- On first launch after upgrading from an earlier preview, the plugin rebuilds the old usage databases. The hub preserves registered devices, enabled and paused states, and enrollment credentials. Upgraded sources automatically resend locally available history. **History stored only in the old plugin database will be deleted.** To preserve it, stop writes and back up the plugin state directory before upgrading.
- Hubs and sources can be upgraded separately. Sync continues while reporting protocols are compatible. If they are incompatible, the affected device's sync pauses and the upgraded side indicates which device needs updating. Sync resumes automatically with the existing settings after upgrading.

#### 🚀 Features

- Configure source enrollment and view reporting status and sync times in the Magpie client.
- Provide four hub dashboard views, Overview, Requests, Sessions, and Context, with navigation, metrics, and statistics organized according to Magpie's native usage views.
- Add hourly, daily, and weekly request trends, a 53-week usage heatmap, model speed metrics, and hourly summaries.
- Show active time and project counts for preset periods on authorized sources in the Sessions view. Show input and output usage, cache metrics, reasoning, and context compression by agent in the Context view.

#### ✨ Improvements

- Adjust device, agent, and model filter menus to fit option names. Truncate long names with an ellipsis and show the full name on hover.
- Unify feedback styles on source and hub settings pages, and place Save and connect below the enrollment configuration card.
- Display invalid enrollment code messages in the current interface language.
- Aggregate source usage by hour, agent, and public model, with private labels grouped as `other`. The hub uses anonymized session summaries and displays numerical capacity and count metrics for device activity.
- Count uncached input, output, and cache reads and writes in token totals. Calculate output speed and time to first content using valid measurement samples.

### 🌐 简体中文

#### 📦 兼容性与升级注意事项

- 从旧预览版升级后，首次启动时插件会重建旧预览版的用量库。中心保留设备登记、启停状态和接入凭据，来源升级后自动重新上报本机仍可读取的历史。**只保存在旧插件库中的历史会被清除。** 如需留存，请在升级前停写并备份插件状态目录。
- 中心和来源可以分别升级。上报协议兼容时正常同步，协议不兼容时暂停该设备的同步，并在已升级的一端提示需要更新哪台设备。升级完成后沿用原配置自动恢复。

#### 🚀 新增

- 支持在 Magpie 客户端配置来源接入、查看上报状态和同步时间。
- 中心看板提供「概览」「请求」「会话」「上下文」四个页面，按 Magpie 原生用量页组织导航、指标和统计内容。
- 请求页支持小时、日和周趋势、近 53 周的用量热力图、模型速度及小时汇总。
- 会话页提供已授权来源的预设周期活跃时长与项目数统计，上下文页按 agent 展示输入与输出用量、缓存、推理和压缩统计。

#### ✨ 改进

- 中心看板的设备、agent 和模型筛选菜单按选项名称调整宽度，过长的名称以省略号显示，悬停可查看全名。
- 统一来源与中心配置页的反馈样式，将「保存并连接」移至接入配置卡片下方。
- 接入码格式错误时，按当前界面语言显示提示。
- 来源按小时、agent 和公开模型汇总用量，私有标签归入 `other`（其他）。中心使用匿名会话摘要，设备运行情况显示容量及数量统计。
- token 用量采用非缓存输入、输出及缓存读写合计，速度和首内容耗时按有效计量样本统计。

## 1.0.0 - 2026-12-07

### 🌐 English

First public preview release.

#### 🚀 Features

- View request counts, token usage, and costs across multiple devices in Magpie Web. Filter by device, period, and usage type, and explore usage distributions by model, provider, and agent.
- Switch between hourly and daily usage trends and view heatmaps for activity throughout the week.
- Provide a Sessions dashboard to view cumulative usage, trends, rankings, and recent sessions by device, period, and agent.
- Keep open dashboards queryable when changes to hub settings trigger a backend reload, with automatic retries for brief connection interruptions.
- Register source devices using enrollment codes and approve enrollment on the hub. Backfill available history on first connection and resume syncing from the hub's confirmed checkpoint after reconnecting.
- Automatically choose a hub reporting port based on the current Magpie gateway or configure it manually. When the listener is temporarily unavailable, the hub continues local collection and queries and retries the saved port automatically.
- Enable local collection on the hub for single-device usage.
- Generate hourly usage summaries and session summaries on source devices and actively report statistics to the hub. Monitor sync progress, device activity, and provider quotas on the hub, and manage source pausing, resumption, and rebuilding.
- Follow Magpie's language settings with support for English, Simplified Chinese, Traditional Chinese, Japanese, and German.

### 🌐 简体中文

首个公开预览版。

#### 🚀 新增

- 在 Magpie Web 集中查看多台设备的请求数、Token 用量和费用，按设备、时段、用量类型筛选，并查看模型、供应商和 Agent 的用量分布。
- 支持在用量趋势中切换小时与日粒度，查看每周各时段的用量热力图。
- 提供会话看板，按设备、时段和 Agent 查看会话累计用量、趋势、排行及最近会话。
- 中心设置引发后台重载时，已打开的看板可继续查询，短暂连接中断支持自动重试。
- 支持通过接入码登记来源设备，由中心批准接入。首次连接补齐可读取的历史，连接恢复后从中心确认的位置继续同步。
- 中心上报监听端口支持根据当前 Magpie 网关自动选择，也可手动设置。监听暂不可用时，中心继续本机采集和查询，并自动重试已保存端口。
- 支持启用中心本机采集，也可在单台设备上使用。
- 在来源设备生成小时汇总和会话摘要，向中心主动上报统计数据。中心可查看设备的同步进度、运行概况和供应商额度，并管理来源的暂停、恢复及重建。
- 界面跟随 Magpie 的语言设置，支持简体中文、繁体中文、英语、日语和德语。
