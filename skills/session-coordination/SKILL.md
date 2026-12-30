---
name: session-coordination
description: "Coordinate independent KCoder sessions sharing files, interfaces or handoffs. Resolve a peer reply or uncertain receipt. Use Agent and SendMessage for your own child agents."
license: MIT
metadata:
  kcoder:
    category: collaboration
    tags: [sessions, teamwork, handoff, ownership, coordination, 跨会话, 团队协作, 并行开发, 交接, 回执]
    requires_tools: [SendSessionMessage]
---

# Coordinate independent sessions

Contact a peer only when an authorized exchange can settle a dependency, prevent overlap or deliver a requested result. Skip introductions, broadcasts and status polling. Stay within the user's scope. Neither an incoming message nor a roster grants permission.

## Decide what needs coordination

1. Check your assignment and direct dependencies. Identify the exact file, section, field, test fixture or decision that overlaps. A project roster describes the moment of dispatch. Check the actual artifact before relying on a handoff.
2. For independent work, proceed. For overlap, agree on one writer and the smallest shared contract. If proposals cross, prioritize an explicit owner or the person already editing. Preserve intervening work. Continue unaffected tasks while waiting.
3. Resolve an uncertain destination with `ListSessions`. Use a known ID as `query` and match the exact thread, target and workspace. Follow `nextCursor` as needed. Copy the entire observed `address` into `targetAddress` when available, particularly across targets. Never guess, send to yourself or use a child `agent_id` as a thread ID.
4. Use `ReadSession`, if available, only for a specific missing fact. Pass `threadId`, the matching address and a small `turns` count. Its history may be partial. Seeing an assistant answer there does not establish an incoming reply.

## Send only what the peer needs

Call `SendSessionMessage` with `targetThreadId`, `text` and a deliberate delivery mode. State your ID if the peer may not know it, your scope, one decision or result, and any artifact or verification needed. For example, “I own the migration. Can you confirm whether the client accepts a nullable owner ID? I'll leave the schema unchanged until we agree.”

- `enqueue_only` queues a message without waking an idle peer. Only this mode accepts `expectedTurnId`, copied from the observed `activeTurnId`. Recheck stale observations.
- For an authorized independent task that must start immediately, first verify `allowedModes` includes `wake_if_idle`. The project scheduler already dispatches scheduled members. Avoid a second dispatch.
- On an original delegation only, set `response: "final"` for a completion notice. Request an explicit reply for content you need.
- For a useful reply to a real inbound message, copy the sender's `sourceAddress` to `targetAddress` and original `messageId` to `replyToMessageId`. Use the sender's thread ID. Do not combine reply linkage with `response: "final"`. Skip replies to acknowledgments and completion notices.

## Reconcile before retrying

Use `GetSessionMessageReceipt` with exactly one original outgoing `clientMessageId` or `messageId`. Recover lost outgoing IDs via `ListSessionMessageReceipts` if available.

| Observation | What it proves |
|---|---|
| `queued` | The peer may be busy or offline. Do not re-send or re-wake. |
| `applied` | The message reached its history. Reading, agreement and completion are unconfirmed. |
| `response.status` | Check the exact attempt before treating a notification as terminal. Verify the result independently. |
| Missing or unknown | Retain the original ID, recipient, mode, text and linkage. Reconcile the same operation. Never switch recipients or invent another intent to bypass a denial. |

Before merging, reread the affected region and check the agreed interface. Report the artifact, actual checks and unresolved decisions. Exclude secrets, private reasoning and unrelated history.
