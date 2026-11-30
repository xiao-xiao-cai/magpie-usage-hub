---
name: magpie-backend-code-style
description: >
  编写、重构或审查 Bun 后端 TypeScript 时使用，检查边界类型、字段映射、模块职责与诊断。纯页面修改不适用。
  Use when writing or reviewing Bun and TypeScript code. Do NOT use for page-only code or to decide public protocol changes.
allowed-tools: Read, Edit, Write, Glob, Bash
---

# 后端代码规范

## 默认规则

- 采用严格 TypeScript、ESM、UTF-8、LF 和两空格缩进。函数和变量用 `camelCase`，类型用 `PascalCase`。协议字段名在边界转换一次。
- HTTP JSON、Options 和磁盘状态以 `unknown` 接收。先校验形状、类型及值域，再以字段白名单构造内部对象。
- 可独立判断的映射与校验使用纯函数。文件、网络和计时器留在拥有相应资源的模块。单次读取已校验属性可就地处理。
- 在能够作出处理决定的位置分类错误。向日志或调用方输出受控类别、阶段、状态码或计数。原始错误和响应正文不得进入诊断。

## 工作流

1. 找到外部值首次进入业务代码的位置和最终消费者。以 `center.requestTimeoutSec` 为例，配置解析器校验秒数并转换为 `timeoutMs`，HTTP 客户端用毫秒设置请求期限。页面控件和请求计时器由各自的模块管理。
2. 在读取处先写 `const payload: unknown = await response.json()`。以原生费用为例，调用方先校验行结构和 `priced`，再按以下规则映射 `cost`。

   ```ts
   function mapCost(priced: boolean, value: unknown): number | null {
     if (!priced) return null
     if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
       throw new ProtocolFailure('invalid_page_row')
     }
     return value
   }
   ```

3. 在上报对象边界核对费用的零值、缺价和无效输入。复用 `src/sync/mapping.ts` 的映射和 `src/sync/protocol.ts` 的协议校验。HTTP 客户端负责解码和状态码，字段映射产生允许上报的对象，调度层决定受控错误是否重试。新增依赖时核对宿主 Bun 兼容性、安装脚本和项目锁文件。
4. 有已配置的类型检查命令时检查类型。有行为变化时，定向验证相关输入和输出对象。

## 输出格式

`代码位置 | 输入或调用方 | 预期返回值或错误类别 | 实际证据`。审查交付还应指出哪种输入会造成哪种后果。

## Gotchas

- `if (cost)` 会漏报已知零费用，`cost ?? 0` 会掩盖缺价。按协议保留 `cost` 的零值或 `null`，汇总同时追踪有价和缺价行数。
- `as` 不验证外部数据。Bun 能加载 `.ts` 也不能证明通过了静态类型检查。
