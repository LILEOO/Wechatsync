---
name: content-studio
description: "Master conversational workflow for multi-account batch content creation, review, headless draft distribution, and recurring automation via Wechatsync Content Studio MCP tools. Orchestrates decoupled Style x Material x WebSearch writing, duplicate-topic scanning, same-platform one-article-one-account routing, cover pool validation, human review or auto_draft self-check, asynchronous background dispatch, and scheduled jobs. Use when the user wants to batch-write articles, switch writing styles, distribute to multiple platform accounts (微信公众号/知乎/掘金/CSDN等矩阵号), check account health, or set up scheduled content generation (批量写文章 / 多账号分发 / 内容工坊 / 推草稿箱 / 定时产文)."
---

# Content Studio

Conversational orchestrator for decoupled batch writing and headless multi-account draft distribution using the Wechatsync Content Studio MCP server.

## Core Principles

1. **Never guess missing inputs**: If style, article count, material/web-search choice, target accounts/preset, or review-vs-auto mode is missing, ask concisely in one round before generating anything.
2. **Same-platform one-article-one-account**: Never route the same article to two accounts on the same platform unless the user explicitly overrides with `allowDuplicateOnSamePlatform: true`. Generate distinct topics/angles for each same-platform account.
3. **Never silently skip human review**: Default to Review Mode. Only run `auto_draft` (automated self-check + direct enqueue) when explicitly instructed by the user or when invoked by a scheduled `auto_draft` job.
4. **Draft-only delivery & risk-control respect**: All platforms deliver to drafts. Never attempt to bypass CAPTCHAs or retry paused/expired accounts in a loop.

## Available MCP Tools

- `list_styles_and_materials` — discovers styles in `<CONTENT_STUDIO_HOME>/styles/` AND compatible local workspace skills (`.agents/skills/`, `.claude/skills/`, e.g. `micro-scenario-promo-writing`), plus `materials/` and `covers/` counts.
- `list_accounts` — lists configured accounts with platform, channel, health status, and `todayCount / dailyLimit`.
- `check_accounts_health` — live-probes login state and risk-control health without requiring Chrome Extension.
- `plan_batch_distribution` — dry-run validation of `batches/<batchId>/manifest.json` (one-article-one-account, cover pool readiness, account health, daily limits, idempotency, estimated stagger duration).
- `execute_batch_sync` — enqueues the batch and launches a detached background worker; returns `jobId` immediately.
- `get_batch_status` — checks live progress, draft URLs, failures, and risk-control alerts by `jobId` or `batchId`.
- `cancel_batch` — gracefully cancels a queued/running background job while preserving already-synced entries.
- `manage_schedules` — `list` / `upsert` / `pause` / `enable` / `sync` / `run` recurring jobs in `config/schedules.yaml`.

## End-to-End Workflow

### Phase 1: Discover Assets & Accounts

Call `list_styles_and_materials` (passing the current workspace directory in `workspaceDirs` so local skills like `micro-scenario-promo-writing` are discovered alongside `<CONTENT_STUDIO_HOME>/styles/`) and `list_accounts` (`enabledOnly: true`).

Also check `<CONTENT_STUDIO_HOME>/config/routing-presets.yaml` if the user mentions a routing preset.

### Phase 2: Interactive Clarification (Decoupled Style × Material × WebSearch)

Verify all 5 required inputs are clear. For any missing item, ask in one concise, structured prompt:

1. **Style (风格)**: Choose from discovered `<CONTENT_STUDIO_HOME>/styles/*` and workspace skills (e.g. `micro-scenario-promo-writing`).
2. **Count (篇数)**: How many articles to generate. Note: if targeting N accounts on the same platform (e.g. 5 WeChat accounts), recommend at least N articles so each account gets a unique article.
3. **Materials & Web Search (素材与联网开关)**:
   - Which local files/folders under `<CONTENT_STUDIO_HOME>/materials/` to use (or none for pure topic ideation).
   - **WebSearch toggle**: explicitly ask whether to enable live web search (ON = use WebSearch/search MCP and fuse with local materials; OFF = strictly use local materials only).
4. **Target Accounts / Preset (目标账号或预设)**: Specific `accountId` list or routing preset name.
5. **Mode (审查模式)**: Default **Review Mode** (generate batch, show summary table, wait for edits/approval before syncing) vs **Auto-Draft Mode** (auto self-check + enqueue immediately).

### Phase 3: Duplicate-Topic Scan & Angle Planning

1. Scan existing `<CONTENT_STUDIO_HOME>/batches/*/manifest.json` titles and summaries to avoid repeating recent topics.
2. Read the selected style's `SKILL.md` (and `style-profile.yaml` if present) and follow every structural, voice, length, and prohibition constraint strictly.
3. Read any selected local material files; if WebSearch is enabled, run targeted searches and synthesize verified facts.
4. Plan distinct topics/angles for every article so that accounts sharing a platform never receive duplicate or near-duplicate pieces. Cross-platform accounts (e.g., `wx-1` + `zhihu-1` + `csdn-1`) may share the same article.

### Phase 4: Generate Batch Artifacts & `manifest.json`

Create a unique batch directory `<CONTENT_STUDIO_HOME>/batches/<YYYY-MM-DD>-<slug>/`:

```text
<CONTENT_STUDIO_HOME>/batches/<batch-id>/
├── manifest.json
└── <article-slug>/
    ├── article.md
    └── assets/          # optional local images
```

Write `manifest.json` matching `BatchManifestSchema`:
```json
{
  "batchId": "2026-11-26-batch-001",
  "createdAt": "2026-11-26T14:00:00.000Z",
  "style": "<style-name>",
  "articles": [
    {
      "articleId": "art-01",
      "title": "Article Title",
      "sourcePath": "art-01/article.md",
      "summary": "Short digest",
      "targetAccounts": ["wx-1", "csdn-1"]
    }
  ],
  "dispatches": []
}
```
- Omit `cover` when relying on automatic cover pool rotation (`covers/by-account/` → `covers/by-style/` → `covers/default/`).

### Phase 5: Review Gate (or Auto Self-Check in `auto_draft`)

- **Review Mode (Default — never skip silently)**:
  Present a Markdown summary table:

  | # | Article ID | Title | Words | Style | Target Accounts | File |
  | :-: | :--- | :--- | :-: | :--- | :--- | :--- |

  Invite targeted edits (e.g., "change #2 title", "drop #4", "re-route #3 to wx-2", "looks good, sync all"). Apply requested edits to the markdown files and `manifest.json` before proceeding.

- **Auto-Draft Mode (Explicit user instruction or scheduled `auto_draft` only)**:
  Run a self-check against the active style's checklist (length, structure, prohibitions, factual consistency). If an article fails, rewrite it at most once; if it still fails, remove its `targetAccounts` (or exclude it from distribution) and report it as needing manual review.

### Phase 6: Dry-Run Plan, Async Dispatch & Monitoring

1. **Dry-run first**: Call `plan_batch_distribution({ batchId })`.
   - If `canExecute` is `false`, report every blocking issue clearly:
     - `DUPLICATE_ARTICLE_ON_PLATFORM`: split into separate articles or ask if the user explicitly wants `allowDuplicateOnSamePlatform: true`.
     - `MISSING_COVER`: instruct the user to add images to `<CONTENT_STUDIO_HOME>/covers/default/` (or specify per-article covers).
     - `ACCOUNT_PAUSED_RISK_CONTROL` / `ACCOUNT_EXPIRED`: show the exact recovery command (`wechatsync studio auth resume <account-id>` or `wechatsync studio auth login <account-id> -p <platform>`).
     - `DAILY_LIMIT_EXCEEDED`: suggest trimming targets or deferring to tomorrow.
   - Show the task count, skipped already-synced count, and estimated stagger duration.
2. **Dispatch asynchronously**: After confirmation (or immediately in `auto_draft`), call `execute_batch_sync({ batchId })`. Report the returned `jobId` immediately—do not block waiting for long stagger intervals.
3. **Monitor / Cancel**: Use `get_batch_status({ jobId })` when the user asks for progress, and `cancel_batch({ jobId })` if they want to abort. For failed items after fixing issues, re-run with `retryFailedOnly: true` (already-synced articles with unchanged content are automatically skipped).

### Phase 7: Recurring Schedules (When Requested)

Use `manage_schedules` when the user wants automated recurring runs:
- `action: "list"` to inspect existing schedules.
- `action: "upsert"` with `schedule: { id, cron, jitterMinutes, style, articleCount, preset | accounts, mode: "generate_only" | "auto_draft", topicPrompt, webhookUrl, enabled }`.
- `action: "sync"` (optionally `dryRun: true` first) to install/update host `launchd` (macOS) or `crontab` (Linux).
- `action: "pause"` / `"enable"` / `"run"` (`skipJitter: true` for immediate test runs).
