# 贡献指南

欢迎通过 Issue 反馈问题、提出建议，或提交 Pull Request 改进 Magpie Usage Hub。

## 开始之前

- 提交 Issue 前先搜索已有报告。使用缺陷报告或功能建议表单，提供与问题有关的信息。
- 对涉及接口、数据结构或较大功能调整的建议，先通过 Issue 讨论使用场景和实现方向。
- 使用合成数据复现问题。公开报告、测试和截图须移除凭据、接入码、个人数据和真实服务地址。

## 开发环境

本项目使用 Bun 运行 TypeScript 后端，使用 HTML、CSS 和 JavaScript 实现插件页面。准备 Git、Bun、Node.js 和 npm。Markdown 链接检查使用 uv，宿主验收需要安装 Magpie。

Fork 本仓库，将代码克隆到本地，再进入项目根目录安装依赖。

```sh
bun install --frozen-lockfile
```

主要实现位置如下。

| 目录或文件 | 用途 |
| --- | --- |
| `server.ts`、`src/` | 插件后台入口、同步、账本和查询服务 |
| `page/` | Magpie 插件配置页 |
| `ui/` | Web 看板及管理页面 |
| `tests/` | 单元测试、集成测试和宿主测试夹具 |
| `scripts/` | 仓库维护与打包工具 |

## 检查和试用

在项目根目录运行检查。

```sh
bun run typecheck
bun test
```

涉及 Markdown 链接时，可以用以下命令检查 README，其他改动过的 Markdown 文件按实际路径一并传入。

```sh
uv run --script scripts/check_local_links.py --root . README.md
```

需要试装插件时，使用独立的 Magpie 测试环境。可按 [Magpie 插件开发文档](https://usemagpie.ai/docs/plugins#test)准备隔离环境，并注册包含项目 `package.json` 的本地目录。

涉及安装包的修改，在项目根目录生成候选归档。

```sh
npm run pack:release
```

归档和校验清单位于 `dist/release/`。核对文件清单，将归档解压后在隔离环境注册其中的 `package/` 目录，验证实际安装和加载结果。

## 提交 Pull Request

1. 从 `main` 创建开发分支，围绕单一问题组织改动。
2. 更新相关测试与用户说明，将本次用户可见的功能变更、修复或升级注意事项写入 [CHANGELOG.md](../CHANGELOG.md) 的「待发布」章节，记录实际执行的验证及待验证事项。
3. 提交改动并向 `main` 发起 Pull Request，按模板说明背景、影响范围和验证结果。界面改动可附截图。
4. 根据 CI 结果和维护者反馈完善改动。维护者将接受的贡献纳入后续发行，保留作者归属，并通过对应版本的发行 PR 更新 `main`。

安全问题请通过[安全报告说明](SECURITY.md)中的渠道反馈。
