---
name: kcoder-settings
description: "Inspect or change KCoder configuration, resolve effective settings, and verify providers, permissions, integrations or client preferences. Skip unrelated coding tasks that merely mention KCoder."
metadata:
  kcoder:
    category: configuration
    references: on_demand
    tags: [settings, provider, credentials, defaults, reasoning, voice, asr, tts, wiki, permissions, jsonc, mcp, hooks, plugins, tui, evolution, 配置, 设置, 模型接入, 语音设置, 快捷键, 连接器]
---

# KCoder settings

Start with the outcome and the running target. Identify the account, workspace and session before changing anything. An SSH target has its own files and credentials. Studio login, gateway access and model authentication are independent.

- For a diagnosis, inspect only relevant fields. Avoid initialization, migration, restarts and writes.
- For an authorized change, preserve unrelated settings and concurrent edits. Confirm which layer owns the field. A session or worker may keep a previous snapshot.
- For a client preference, use the corresponding client. Speech services and connection policies belong to the serving Gateway. Model defaults and tool permissions belong to the execution target.

## Read the smallest useful view

Call `Config` directly if attached. If discovery is available, use `ToolSearch` once with the exact name `Config` and follow its receipt on the next request. Do not repeatedly discover a visible tool. Choose the query needed, skipping earlier steps when the path is known.

Find keys in a section.

```json
{"action":"list","setting":"knowledge"}
```

Check a field's type, writability and constraints.

```json
{"action":"describe","setting":"knowledge.retrieval_enabled"}
```

Read the effective value.

```json
{"setting":"knowledge.retrieval_enabled"}
```

Omit `value` for a read. A null value requests a clear. For an authorized user-level change, send a typed value. Config has no scope argument.

For an unsupported field or a source check, use the selected target's UI or the CLI entry identified at activation. Retain its profile, working directory and overlays. Useful read-only commands include `kcoder config path`, `kcoder config get permission_mode --source` and `kcoder config validate`. Never assume a different binary on PATH uses the same profile.

## Choose one reference when needed

Use `Read` on the relevant file relative to the Skill base directory. A missing resource does not authorize a broader filesystem search.

| Topic | Guide |
| --- | --- |
| Endpoint, model, authentication, limits or reasoning | [Providers](references/settings/providers.md) |
| Recognition, playback and duplex calls | [Voice](references/settings/voice.md) |
| Profiles, discovery, skills and tool selection | [Tools and skills](references/settings/skills.md) |
| Servers, transport and inheritance | [MCP](references/settings/mcp.md) |
| Marketplace, ownership and activation | [Plugins](references/settings/plugins.md) |
| Events, actions and verification | [Hooks](references/settings/hooks.md) |
| Retrieval, organization and import failures | [Personal Wiki](references/settings/wiki.md) |
| Proposals, ratings and rollback | [Self-improvement](references/settings/evolution.md) |
| Channels, peer messages and goals | [Runtime](references/settings/runtime.md) |
| Targets, accounts, recovery and client preferences | [Studio](references/settings/studio.md) |
| Copy, rendering, outline and navigation | [TUI](references/settings/tui.md) |
| Background requests and isolation | [Training](references/settings/training.md) |

## Change and verify

`KCODER_CONFIG_DIR` takes precedence over `KCODER_HOME`. The usual profile is `~/.config/kcoder`. On Windows check the running build's actual path. Never change access controls to work around a read failure.

Ordinary settings merge in order from defaults, user, executable directory, project, project-local and explicit settings files, then applicable environment and CLI overrides. Some policies are user-only. Preserve sibling models because a higher layer's `models` table replaces the earlier table. Check the schema rather than editing it. Keep unknown formats intact. `config init` and `config migrate` change files.

For CLI writes choose `--scope user`, `project` or `local` as requested. Removing a value can reveal an inherited one. Store credentials through the target's private mechanism or `kcoder auth`. Never expose keys in settings, commands, chat or logs. Keep keyring references, login and device authorizations intact.

Read the field and its source back. Distinguish saved, effective on the next turn, and tested with the requested workload. A successful connection check cannot establish that a full conversation fits. For a lost write receipt check the original operation before retrying.
