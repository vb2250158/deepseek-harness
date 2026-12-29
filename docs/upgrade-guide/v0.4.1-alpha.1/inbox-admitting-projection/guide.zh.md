---
kind: upgrade-guide
description: "SessionSnapshot 以对账后的 inbox（InboxDisplay）替代 pendingSubmissions，PendingSubmissionPlacement 移除 'transcript'，ChatFlowOwnerProps 新增必填字段 admittingInputs，SessionProjectionMap 在 inbox 旁新增 admitting 投影。"
---

# 将步骤准入从收件箱队列分拆并统一客户端 SessionSnapshot.inbox

[English](guide.md) | 中文

## 变更

步骤准入投影现已从待处理队列投影中拆出，并在客户端统一对账为单一的 `SessionSnapshot.inbox` 显示状态：

- `@deepseek-ai/dsh-agent/types`：新增 `AdmittingState`、`AdmittingWireState`、`InboxSettlement` 以及 `SessionProjectionMap.admitting`。`InboxState` 与 `InboxWireState` 保持纯 `{ 'next-turn', 'next-step' }` 队列结构不变。
- `@deepseek-ai/dsh-api-session-controller/client`：`PendingSubmissionPlacement` 从 `'transcript' | 'queued' | 'steering'` 变更为 `'queued' | 'steering'`，`SessionSnapshot` 将 `pendingSubmissions` 替换为 `readonly inbox: InboxDisplay`（`queue`、`admitting`、`steering`、`latestLocalChat`、`steeringId`、`hasUnsettled`，空值常量为 `EMPTY_INBOX_DISPLAY`），由 `Session` 统一对账本地提交、Host `inbox` 与 `admitting` 投影及持久 `user/message` 历史得出。
- `@deepseek-ai/dsh-client-ui-chat/client`：`ChatFlowOwnerProps` 新增必填字段 `readonly admittingInputs`，渲染在 `RunningStatus` 与空开场 Turn 控制行之前。本 fork 的 `UserRowOrigin` 新增 `admitting` 分支，`submission` 新增必填字段 `pending` 和 `batchStart`。

如果代码构造 `SessionSnapshot` fixture（测试前置数据）、读取 `SessionSnapshot.pendingSubmissions`、判断 `PendingSubmission.placement === 'transcript'`、自定义 `conversation.chat.flow` 或 `conversation.chat.user.row.body` 的 slot 渲染器，或构造 `UserRowOrigin`，请按下列步骤适配。

## 迁移

1. 将快照夹具中的 `SessionSnapshot.pendingSubmissions` 替换为 `inbox: EMPTY_INBOX_DISPLAY`，移除对 `submission.placement === 'transcript'` 的分支判断，并改为直接读取 `session.inbox`（`queue`、`admitting`、`steering`、`hasUnsettled`），不再手工对账 `pendingSubmissions` 与 `useProjection('inbox')`。
2. 更新自定义的 `conversation.chat.flow` 槽位渲染器：将 `props.admittingInputs` 渲染在运行状态与空开场 Turn 控制行之前，并将 `props.pendingInputs` 保持在运行状态之后（忽略 `props.admittingInputs` 仍会通过 `pnpm run typecheck`，因此需要在第 4 步手动确认）。
3. 在本 fork 的 `conversation.chat.user.row.body` 中，保留 `pending-steering`、`submission` 和 `durable` 的处理，并增加 `origin.kind === 'admitting'` 分支。构造 `admitting` 和 `submission` 时都要提供 `batchStart`，仅已准入的 steering（中途引导）批次首行设为 `true`，其余设为 `false`。构造 `submission` 时还要提供 `pending`，仅在 Inbox 将本地回显列入 steering 时设为 `true`。
4. 运行 `pnpm run typecheck`。在空闲且队列为空时发送 `queue` 提示词，确认从准入到持久 `user/message` 接管，Chat 始终只显示一个气泡且 QueueDock 不闪烁。Stop 后若队列仍有消息，再次发送并确认：先前的消息运行时，新提示词仍可在 QueueDock 编辑。在轮次执行中发送 steering 消息，确认该行从待处理切换到准入时只显示一次，批次起始标记只出现在首行。
