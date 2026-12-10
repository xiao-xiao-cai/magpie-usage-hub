<div align="center">

# Magpie Usage Hub

集中查看多台设备的 Magpie 用量。

[![npm](https://img.shields.io/npm/v/magpie-usage-hub?style=flat)](https://www.npmjs.com/package/magpie-usage-hub)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat)](LICENSE)
[![Magpie](https://img.shields.io/badge/Magpie-Plugin-6366f1?style=flat)](https://usemagpie.ai/)
![Languages](https://img.shields.io/badge/Languages-5-teal?style=flat)
[![Downloads](https://img.shields.io/npm/dm/magpie-usage-hub?style=flat)](https://www.npmjs.com/package/magpie-usage-hub)

[English](README.md) | 简体中文

</div>

Magpie Usage Hub 是 Magpie 的用量汇总插件，将多台设备的请求数、token 用量、费用和会话统计集中到一个 Web 看板，方便查看设备运行状态、比较模型开销和分析使用趋势。也支持单台设备独立使用。

## 📊 功能

- **概览：** 查看各设备的连接状态、同步进度、进行中与排队请求数、可用模型和供应商数量，以及所选时段的用量、费用和请求趋势。
- **请求：** 按设备、Agent 和模型分析用量、费用、成功率、缓存命中率、输出速度及首字耗时。提供小时、日和周趋势，年度热力图、模型排行及小时汇总。
- **会话：** 查看会话累计用量、活跃时段、Agent 与模型分布、会话排行及最近会话。获得 Magpie 会话读取授权后，可查看原生会话标题及预设周期的活跃时长和项目数。
- **上下文：** 按 Agent 分析输入与输出 token、缓存命中率、推理 token、上下文压缩情况及样本覆盖。

## ✨ 特性

- **集中管理：** 使用同一个插件在不同设备上配置中心或来源角色，通过接入码登记设备，并在中心统一管理采集及同步状态。
- **灵活筛选：** 支持今天、近 24 小时、近 7 天、近 30 天、90 天、全部时间和自定义整点范围。
- **自动同步：** 首次接入补齐可读取的历史用量，连接恢复后继续同步。
- **原生计量：** token 统计包含非缓存输入、输出及缓存读写，费用采用 Magpie 的已计价估算金额。
- **原生体验：** 界面跟随 Magpie 的深浅主题和语言，支持英语、简体中文、繁体中文、日语及德语。

## 🚀 安装与接入

在中心和来源设备上都安装同一个插件。

```sh
magpie plugin add npm:magpie-usage-hub
```

1. 在中心设备的 Magpie Web 中打开插件，选择「中心」，设置私网监听 IP、端口和允许上报的私网范围，保存配置。
2. 前往「来源管理」，点击「添加设备」，登记来源设备并复制接入码。
3. 在来源设备的 Magpie 客户端或 Web 中打开插件，选择「来源」，粘贴接入码并点击「保存并连接」。
4. 在中心批准设备接入，首次使用时确认创建账本，即可开始同步和查看用量。

单台设备使用时，将中心监听 IP 留空并保存配置，在「来源管理」启用中心本机采集即可。

## 🔒 数据范围与隐私

来源设备在本机汇总用量，再向指定中心发送统计数据，私有模型和 Agent 标签归入「其他」，原始请求、会话标识、会话正文及供应商账号等信息保留在本机。

会话标题、活跃时长和项目数遵循各设备的 Magpie 会话读取授权，标题可能包含首条用户消息的摘要，请按需授权，撤销授权后，对应的已同步标题会随下一次采样和同步清除。

[版本更新记录](CHANGELOG.md)
