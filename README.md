<div align="center">

# Magpie Usage Hub

A unified usage dashboard for Magpie across multiple devices.

[![npm](https://img.shields.io/npm/v/magpie-usage-hub?style=flat)](https://www.npmjs.com/package/magpie-usage-hub)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat)](LICENSE)
[![Magpie](https://img.shields.io/badge/Magpie-Plugin-6366f1?style=flat)](https://usemagpie.ai/)
![Languages](https://img.shields.io/badge/Languages-5-teal?style=flat)
[![Downloads](https://img.shields.io/npm/dm/magpie-usage-hub?style=flat)](https://www.npmjs.com/package/magpie-usage-hub)

English | [简体中文](README.zh-CN.md)

</div>

Magpie Usage Hub brings requests, token usage, costs, and session statistics into a single dashboard in Magpie Web. Monitor device activity, compare model costs, and explore usage trends across devices or on a single device.

## 📊 Features

- **Overview.** Track device connectivity, sync progress, active and queued requests, available models and providers, and usage, costs, and request trends over the selected period.
- **Requests.** Analyze usage, costs, success rates, cache hit rates, output speed, and time to first token by device, agent, and model. Explore hourly, daily, and weekly trends, yearly heatmaps, model rankings, and hourly summaries.
- **Sessions.** Explore cumulative session usage, activity patterns, agent and model distributions, session rankings, and recent sessions. Authorize session reading in Magpie to view native session titles, active time, and project counts for preset periods.
- **Context.** Analyze input and output tokens, cache hit rates, reasoning tokens, context compression, and sample coverage by agent.

## ✨ Highlights

- **Centralized management.** Configure the same plugin as a hub or source on different devices, register devices with enrollment codes, and manage collection and sync from the hub.
- **Flexible filtering.** Choose today, the last 24 hours, 7 days, 30 days, 90 days, all time, or a custom range aligned to full hours.
- **Automatic sync.** Import available usage history on first connection and resume synchronization when connectivity is restored.
- **Native usage metrics.** Token totals include uncached input, output, and cache reads and writes. Costs use Magpie's estimates for priced usage.
- **Native experience.** Follows Magpie's light and dark themes and supports English, Simplified Chinese, Traditional Chinese, Japanese, and German.

## 🚀 Getting Started

Install the same plugin on the hub and source devices.

```sh
magpie plugin add npm:magpie-usage-hub
```

1. Open the plugin in Magpie Web on the hub device, choose **Hub**, configure the private listen IP, port, and allowed source networks, then save the hub settings.
2. Open **Source management**, select **Add device**, register a source device, and copy its enrollment code.
3. Open the plugin in the Magpie client or Web on the source device, choose **Source**, paste the enrollment code, and select **Save and connect**.
4. Approve the device on the hub and confirm ledger creation on first use to start syncing and viewing usage.

For a single-device setup, leave **Listen IP** blank, save the hub settings, and select **Enable local collection** in Source management.

## 🔒 Data & Privacy

Source devices aggregate usage locally and send statistics to the configured hub. Private model and agent labels are grouped as Other. Raw requests, original session identifiers, conversation contents, and provider account information remain on the device.

Session titles, active time, and project counts follow the session-reading permissions in Magpie on each device. Titles may include a summary of the first user message, so grant access as needed. Synced titles for revoked permissions are cleared on a subsequent sampling and sync cycle.

[Changelog](CHANGELOG.md)
