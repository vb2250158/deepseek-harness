---
kind: upgrade-guide
description: "自定义 Session 投影适配器和模型选择响应现在须提供 Session 游标。"
---

# 为 Session 模型选择提供游标

[English](guide.md) | 中文

## 变更

公开的 Session 类型现在携带游标，客户端据此判断投影是否已追上宿主确认的模型选择。自定义 `ProjectionsFace` 实现需要提供 `seqOf(key)`。构造 `SessionSelectModelValue` 的自定义提供者和测试替身需要同时填写 `selected` 和 `asOfSeq`。

## 迁移

1. 在使用 `@deepseek-ai/dsh-api-session-controller/client` 的适配器中实现 `ProjectionsFace.seqOf(key)`，返回与 `faceOf(key)` 当前值关联的宿主游标。该键没有值或值没有序号时，返回 `undefined`。
2. 如果集成会构造成功的 `SessionSelectModelValue`，请将 `asOfSeq` 设为返回的选择已生效，且仍是当前值的 Session 日志序号。刚提交的选择使用该事件的序号。
3. 为集成运行类型检查。在模型选择测试中，让投影晚于成功响应到达，确认较旧的投影到达和最新投影追上时，界面都显示已确认的选择。只读取 `selected` 的客户端可以沿用现有代码。
