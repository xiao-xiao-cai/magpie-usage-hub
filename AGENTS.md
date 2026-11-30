# Magpie Usage Hub 开发约定

## 项目概览

Magpie Usage Hub 使用同一安装包提供中心和来源两种角色。来源读取本机回环原生接口并主动上报。中心将确认收到的用量和检查点写入 SQLite，通过 Magpie Web 看板查询。全新安装先选择角色，首次建库经中心管理员确认。[部署接入](docs/07-部署接入与运行维护.md) · [验收记录](docs/08-开发阶段与验收计划.md)

## 功能开发

- 修改计量字段、分桶或来源筛选时，按网关和本机会话记录核对字段白名单、原始时间、缓存状态和估价，并核验两种角色的本机请求均使用 `computer=this`。[网关接口与用量数据规范](docs/04-网关接口与用量数据规范.md)
- 配置页通过原生 Options 保存角色和设置，中心 Web 页面代理负责看板和管理接口。修改交接时，核对保存读回、宿主读取和持锁宿主采用的修订。[配置与诊断](docs/06-配置与诊断页面设计.md)
- 修改上报、接入和角色切换时，核对凭据范围、并发修订、建库确认、角色定时清理和回执丢失。用量、游标及回执同事务提交。[同步与故障恢复](docs/05-同步流程与故障恢复设计.md)

## 操作边界

### Always

- 分开授权看板查询、配置管理和来源上报。每个来源使用专用上报凭据，来源的连接须来自中心允许的私网范围。HTTPS 校验证书，诊断输出受控错误类别，示例和测试夹具使用合成数据。
- 在插件专用状态目录保存来源身份、互斥信息及中心账本。插件页负责配置、看板和诊断，后台同步和账本写入由持锁 Bun 宿主持有。
- 本地可按任务需要建分支、暂存和提交本次改动。保留已有工作区和暂存内容，提交前审查实际纳入的文件。

### Ask First

- 变更采集范围、公开接口或部署架构前，向用户确认。切换旧版部署前核对备份、维护窗口及回退范围。
- 在真实节点安装或启动插件、修改配置或执行写入测试前，确认操作已获本次任务授权。
- 推送、调整远端可见性、创建远端 PR、发布版本，以及可能丢失改动或改写历史的 Git 操作，须先确认具体操作和范围。

### Never

- ❌ 禁止在页面响应或日志中暴露来源凭据、账号标识、会话 ID、模型请求与响应正文或原始错误文本。禁止向重定向目标转发来源凭据。
- ❌ 禁止把原生账本文件作为插件的采集接口，或直接改动原生账本。插件通过公开的原生网关 API 获得用量。

## 开发与验证

- 批量新增、移动或删除源码文件，拆分或合并模块，或重构跨模块接口与调用关系后，在仓库根目录运行 `codegraph index .` 重建索引。分阶段重构时，每完成一轮结构调整就刷新一次，再用 CodeGraph 分析下一步。运行 `codegraph status .` 确认索引为最新后，再依据查询结果判断影响范围。
- 本地调试按开发指南创建独立 Magpie 配置和回环端口，加载本地插件目录。用 `magpie --version` 核对环境。使用 `magpie plugin list --json` 检查加载结果时，注意该命令可能启动临时 Bun 宿主。
- 按受影响的行为选择 L0 静态检查、L1 定向验证、L2 模块集成或 L3 隔离宿主验收。可以直接选择需要的级别。当前结果能够证明预期行为及相关失败条件时即可结束。全量回归的适用条件见分级测试 Skill。
- 用量改动按涉及的边界选择合成响应、模拟 HTTP 或临时状态验证。依赖宿主生命周期时使用隔离实例。实机验收按维护窗口核对单向连接、历史补齐、开发期切换、网关回环和宿主重载。分别记录实际版本、场景和待验证项。
- 开发功能或修复用户可见行为时，按文档更新 Skill 检查文档影响，并在同一任务内补充对应说明。

## 项目 Skills

审查代码实现时选对应端的代码规范。任务涉及界面外观时，按前端风格设计 Skill 选读相关专题。例如调整按钮的键盘焦点时，用设计规范确定轮廓颜色、宽度与偏移，用前端代码规范检查 `:focus-visible` 的实现。修改页面读写或后台行为时，再选对应端的开发规范。只有修改跨到另一端的接口或消费逻辑时，才加入另一端的规范。决定验证范围时统一查分级测试。

例如修改查询超时时，页面保存与读回归前端开发，配置解析与 HTTP 超时归后端开发。要判断保存后何时重载 Bun，查插件接入规范。修改配置保存时，由分级测试选择能观察修订冲突和写入失败的最小环境。

| 任务 | Skill |
| --- | --- |
| 设计 Magpie 界面、对齐原生样式或对照截图验收；查卡片间距、字号、金额与 token 显示、插件首帧主题 | [magpie-frontend-design](.agents/skills/magpie-frontend-design/SKILL.md) |
| 编写或审查插件页 HTML、CSS、JavaScript，检查控件语义、焦点和事件实现 | [magpie-frontend-code-style](.agents/skills/magpie-frontend-code-style/SKILL.md) |
| 编写或审查 Bun 后端 TypeScript、字段映射和错误处理 | [magpie-backend-code-style](.agents/skills/magpie-backend-code-style/SKILL.md) |
| 开发配置页、诊断页，调整页面的数据读取、保存或恢复流程 | [magpie-frontend-development](.agents/skills/magpie-frontend-development/SKILL.md) |
| 修改后台行为，追踪调用方、状态、重试或任务生命周期 | [magpie-backend-development](.agents/skills/magpie-backend-development/SKILL.md) |
| 修改宿主入口、插件 Options、页面桥或安装包 | [magpie-plugin-development](.agents/skills/magpie-plugin-development/SKILL.md) |
| 选择 L0–L3 验证级别，判断扩大范围或停止的条件 | [magpie-testing](.agents/skills/magpie-testing/SKILL.md) |
| 操作本地分支、暂存、提交或远端 Git | [magpie-git-workflow](.agents/skills/magpie-git-workflow/SKILL.md) |
| 编辑 README、项目说明，或随功能、接口、配置和验证变化更新文档 | [magpie-docs-update](.agents/skills/magpie-docs-update/SKILL.md) |

## 文档入口

- 确定首版范围、目标版本与模块职责。[功能规格与索引](docs/01-插件定位与功能规格.md) · [开发基线与兼容性](docs/02-开发基线与兼容性.md) · [整体架构](docs/03-整体架构与模块职责.md)
- 核对查询范围、字段、修订和失败后的恢复。[网关接口与用量数据规范](docs/04-网关接口与用量数据规范.md) · [故障恢复](docs/05-同步流程与故障恢复设计.md)
- 开发配置页或接入实际部署。[配置与诊断页面设计](docs/06-配置与诊断页面设计.md) · [部署接入与运行维护](docs/07-部署接入与运行维护.md)
- 查开发顺序、不同运行形态的已有证据和待验项。[开发阶段与验收计划](docs/08-开发阶段与验收计划.md)
- 查插件入口、Windows 隔离环境、本地调试和分发。[Magpie 插件开发指南](docs/Magpie插件开发指南.md)
- 按任务从[前端风格设计 Skill](.agents/skills/magpie-frontend-design/SKILL.md)选读规则与图例。核对原生样式出处、Usage Hub 样式落点或完整 CSS 示例时，查[前端风格设计指南](docs/magpie前端风格设计指南.md)及其 [CSS 速查](docs/magpie前端风格设计指南-附CSS速查.css)。
- 查首次公开前的许可、历史和发布范围。[GitHub 首次开源准备](docs/GitHub开源准备.md)
