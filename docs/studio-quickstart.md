# Wechatsync Content Studio Quickstart

Headless multi-account writing & draft distribution studio driven directly from Claude Code.

## 1. Environment Variables

Set two environment variables in your shell profile (`~/.zshrc` or `~/.bashrc`):

```bash
# Independent data directory for styles, materials, covers, vault, batches, and logs
export CONTENT_STUDIO_HOME="$HOME/.content-studio"

# Master passphrase for AES-256-GCM encryption of account credentials in vault/
export CONTENT_STUDIO_VAULT_KEY="replace-with-a-strong-random-passphrase"
```

> Keep `CONTENT_STUDIO_VAULT_KEY` secret and never commit `$CONTENT_STUDIO_HOME/vault/` to git.

## 2. Initialize Workspace

```bash
wechatsync studio init

# Optional: import existing writing skills (e.g., micro-scenario-promo-writing)
wechatsync studio init --import-skills /path/to/your/.agents/skills
```

This creates the standard directory structure under `$CONTENT_STUDIO_HOME`:
- `styles/` — writing style Skills (`<style-name>/SKILL.md`)
- `materials/` — local reference materials organized by topic/client
- `covers/default/`, `covers/by-style/`, `covers/by-account/` — cover image rotation pools
- `config/` — `accounts.yaml`, `risk-control.yaml`, `routing-presets.yaml`, `schedules.yaml`
- `vault/` — per-account AES-256-GCM encrypted credentials (`0600`)
- `batches/` — generated articles and `manifest.json` idempotency ledgers

## 3. Register MCP Server in Claude Code

```bash
claude mcp add wechatsync \
  -e CONTENT_STUDIO_HOME="$HOME/.content-studio" \
  -e CONTENT_STUDIO_VAULT_KEY="$CONTENT_STUDIO_VAULT_KEY" \
  -- npx -y @wechatsync/mcp-server
```

Verify the 8 headless Studio tools are available (`list_accounts`, `check_accounts_health`, `list_styles_and_materials`, `plan_batch_distribution`, `execute_batch_sync`, `get_batch_status`, `cancel_batch`, `manage_schedules`).

## 4. Add Platform Accounts

### Option A: WeChat Official Account API (Recommended for WeChat)

1. In [mp.weixin.qq.com](https://mp.weixin.qq.com) → **开发 → 基本配置**, obtain your `AppID` and `AppSecret`, and add your machine's egress IP to the **IP 白名单**.
2. Register the account:

```bash
wechatsync studio auth add-official wx-main \
  --alias "主公众号" \
  --app-id "wx1234567890abcdef" \
  --app-secret "your-app-secret"
```

### Option B: Cookie-Based Platforms via Playwright Login Helper

Supports all 19 open-source NodeRuntime platforms (`zhihu`, `juejin`, `csdn`, `weibo`, `bilibili`, `baijiahao`, `yuque`, `douban`, `sohu`, `xueqiu`, `woshipm`, `51cto`, `imooc`, `oschina`, `segmentfault`, `cnblogs`, `eastmoney`, `aliyun`, `weixin`):

```bash
wechatsync studio auth login csdn-main -p csdn --alias "CSDN 技术号"
wechatsync studio auth login zhihu-main -p zhihu --alias "知乎专栏号" --proxy "http://127.0.0.1:7890"
```

A visible browser window opens; complete login/QR scan and the CLI captures cookies + fixed `User-Agent` into `vault/<account-id>.enc.json`.

### Option C: Transfer Credentials to a Headless Linux Server

```bash
# On local Mac
wechatsync studio auth export csdn-main -o csdn-main.bundle.json --passphrase "one-time-pass"

# Copy bundle securely to server, then import
wechatsync studio auth import csdn-main.bundle.json --passphrase "one-time-pass"
```

### Health Check & Risk-Control Recovery

```bash
wechatsync studio auth health                 # probe all accounts
wechatsync studio auth resume <account-id>    # resume after resolving CAPTCHA / risk-control pause
```

## 5. Populate the Default Cover Pool

WeChat Official Account API requires a valid cover image (`thumb_media_id`) for every draft. Drop `.jpg`, `.png`, or `.webp` images into:

1. `$CONTENT_STUDIO_HOME/covers/by-account/<account-id>/` (highest priority)
2. `$CONTENT_STUDIO_HOME/covers/by-style/<style-name>/`
3. `$CONTENT_STUDIO_HOME/covers/default/` (global fallback)

When an article does not specify its own cover, the engine rotates images automatically using a persistent cursor so consecutive articles do not reuse the same cover.

## 6. Configure Recurring Schedules

Edit `$CONTENT_STUDIO_HOME/config/schedules.yaml` (or ask Claude Code to configure it via `manage_schedules`), then sync to your host scheduler (macOS `launchd` / Linux `crontab`):

```bash
wechatsync studio schedule sync --dry-run   # preview generated plist / crontab entries
wechatsync studio schedule sync             # apply to host scheduler
wechatsync studio schedule run daily-tech --no-jitter  # trigger an immediate test run
```

Each scheduled run executes in two decoupled phases:
1. **Phase 1**: Random jitter + account health pre-check → `claude -p` writes and self-checks articles into `batches/<id>/manifest.json` and exits immediately.
2. **Phase 2**: If `mode: auto_draft`, the deterministic Node dispatcher pushes drafts with per-platform serial staggering and sends a summary report (plus optional Webhook).

## 7. Using Skills in Claude Code

### Extract a New Writing Style (`style-extractor`)

> "用 style-extractor 从这两篇范文提炼一个叫 `founder-memo` 的写作风格：`/path/to/ref1.md`、`/path/to/ref2.md`"

Claude analyzes 7 style dimensions, writes a 1-paragraph sample preview for your approval, and saves `SKILL.md` + `style-profile.yaml` + `examples/` under `$CONTENT_STUDIO_HOME/styles/founder-memo/`.

### Batch-Write & Distribute (`content-studio`)

> "用 content-studio 帮我写 3 篇文章：风格用 `micro-scenario-promo-writing`，素材读 `materials/saas-crm`，不开联网搜索，分别发到 `wx-1`、`wx-2`、`wx-3`（每号一篇不重复），先让我审查再发。"

Claude scans past batches to avoid duplicate topics, generates 3 distinct articles into `batches/<batch-id>/`, displays a review table for targeted edits, runs `plan_batch_distribution`, and launches `execute_batch_sync` in the background.
