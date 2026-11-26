# Agent-Driven Multi-Account Content Studio Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn Wechatsync into a Claude Code conversational, headless, multi-account batch content writing, review, anti-risk-control draft distribution, and two-phase scheduled publishing studio.

**Architecture:** Add a Node-native `@wechatsync/studio-engine` workspace package implementing `@wechatsync/core`'s `RuntimeInterface` (`NodeRuntime`), AES-256-GCM encrypted per-account credential vault, Tier 1 WeChat Official Account draft API with cover-pool rotation, same-platform one-article-one-account planner, serial jittered dispatcher with circuit breaking and detached background workers, and a two-phase host scheduler. Expose this engine through 8 new local-`stdio` MCP tools in `@wechatsync/mcp-server`, management/Playwright-login subcommands in `@wechatsync/cli`, and two Claude Code Skills (`style-extractor`, `content-studio`).

**Tech Stack:** TypeScript 5, Node.js >=20 (ESM + `undici`), Yarn workspaces, Vitest, tsup, Zod, `yaml`, `marked`, `juice`, `linkedom`, `@modelcontextprotocol/sdk`, Commander, Playwright (login helper CLI).

**Spec:** `docs/superpowers/specs/2026-11-26-agent-content-studio-design.md`

## Global Constraints

- Node.js >= 20; workspace package manager is `yarn` (`packages/*`); build with `tsup`, test with `vitest`, typecheck with `tsc --noEmit`.
- Single-machine deployment only: MCP runs over local `stdio` directly reading `<CONTENT_STUDIO_HOME>` (default `~/.content-studio`, overridable via `CONTENT_STUDIO_HOME`).
- Draft-only publishing everywhere: all channels must push to platform draft boxes (`draftOnly: true`); never call public live-publish endpoints.
- Anti-risk-control hard rules: never brute-force retry on 401/403/429/CAPTCHA signals and never attempt CAPTCHA bypass; trip `paused_risk_control` immediately for the affected account without blocking healthy accounts.
- Default risk-control floors: same-platform accounts run strictly serially with random delay `30_000–180_000 ms`, default per-account `dailyLimit = 5`, schedule `jitterMinutes` default `0–25`.
- Same-platform content policy: at most 1 account per `platform` per `articleId` unless `allowDuplicateOnSamePlatform: true` is explicitly passed.
- Cover resolution priority for cover-required platforms (WeChat Official API): explicit article cover → `covers/by-account/<accountId>/` → `covers/by-style/<style>/` → `covers/default/` (rotating cursor); block in dry-run plan if empty.
- v1 scope boundary: do NOT modify `packages/extension`; preserve backward compatibility for existing `wechatsync` CLI commands and legacy MCP tools (`list_platforms`, `check_auth`, `sync_article`, `extract_article`, `upload_image_file`).
- All 19 open-source `@wechatsync/core` publish adapters (`weixin`, `zhihu`, `juejin`, `csdn`, `weibo`, `bilibili`, `baijiahao`, `yuque`, `douban`, `sohu`, `xueqiu`, `woshipm`, `51cto`, `imooc`, `oschina`, `segmentfault`, `cnblogs`, `eastmoney`, `aliyun`) must run through `NodeRuntime`.

## Review Focus

1. **Missing `CONTENT_STUDIO_VAULT_KEY` or corrupted `vault/<id>.enc.json`**: must throw a structured, actionable error naming the env var or file path rather than a raw crypto decipher stack trace or silent logged-out state (pinned in Task 1).
2. **Stale account lock file after a killed/crashed worker**: next dispatch must inspect the recorded PID, reclaim dead locks automatically, and never deadlock an account indefinitely (pinned in Task 4).
3. **Missing or oversized (>10 MB) local image in Markdown pushed via Tier 1 WeChat Official API**: must fail before calling `draft/add` with the exact offending file path instead of pushing broken relative image links (pinned in Task 3).
4. **Partial batch retry after editing one article**: unchanged `synced` pairs (matching `contentHash`) must be skipped while edited articles (changed `contentHash`) are re-synced cleanly without duplicating untouched accounts (pinned in Task 4).
5. **Studio MCP tools invoked on a headless server with no Chrome Extension connected**: all 8 new studio tools must work without touching `bridge.isConnected()`, while legacy `sync_article` continues returning the extension-not-connected error (pinned in Task 7).

---

## File Structure Map

| Path | Responsibility |
| :--- | :--- |
| `packages/studio-engine/package.json`, `tsconfig.json`, `tsup.config.ts`, `vitest.config.ts` | New workspace package `@wechatsync/studio-engine` build/test config |
| `packages/studio-engine/src/types.ts` | Zod schemas and TS types for workspace configs, vault records, manifest, jobs, schedules |
| `packages/studio-engine/src/workspace.ts` | `<CONTENT_STUDIO_HOME>` directory resolution, bootstrapping, YAML/JSON atomic IO |
| `packages/studio-engine/src/vault.ts` | AES-256-GCM per-account encrypted credential store (`0600` files, `scryptSync`) |
| `packages/studio-engine/src/runtime/node-runtime.ts` | Headless `NodeRuntime` implementing `@wechatsync/core`'s `RuntimeInterface` (isolated Cookie Jar, headerRules, proxy, `linkedom`) |
| `packages/studio-engine/src/runtime/adapter-factory.ts` | Registry instantiating all 19 open-source `@wechatsync/core` adapters on a `NodeRuntime` |
| `packages/studio-engine/src/channels/cover-pool.ts` | Priority-ordered cover resolution + persistent rotation cursor (`state/cover-cursors.json`) |
| `packages/studio-engine/src/channels/wechat-html.ts` | Markdown + optional footer → WeChat inline-styled HTML (`marked` + `juice`) + local image validation |
| `packages/studio-engine/src/channels/wechat-official-api.ts` | Tier 1 WeChat Official Account draft API (`access_token` cache, `add_material`, `uploadimg`, `draft/add`) |
| `packages/studio-engine/src/dispatch/risk-control.ts` | Risk-signal classifier, `paused_risk_control` circuit breaker, daily counters, per-account PID lock |
| `packages/studio-engine/src/dispatch/planner.ts` | `planBatchDistribution()` dry-run validation (one-article-one-account, covers, health, limits, idempotency, ETA) |
| `packages/studio-engine/src/dispatch/dispatcher.ts` | `BatchDispatcher` (serial same-platform + jitter, cross-platform concurrency, channel routing, manifest ledger updates, cancellation) |
| `packages/studio-engine/src/jobs/job-manager.ts` | `JobManager` (`enqueueBatchJob`, `getJobStatus`, `cancelJob`, detached worker spawn) |
| `packages/studio-engine/src/jobs/worker-entry.ts` | Detached Node process entrypoint executing a queued job |
| `packages/studio-engine/src/scheduler/runner.ts` | Two-phase schedule runner (jitter + pre-flight health check → `claude -p` generation → deterministic dispatch → report/webhook) |
| `packages/studio-engine/src/scheduler/host-sync.ts` | Generates/installs macOS `launchd` plists or Linux `crontab` managed blocks |
| `packages/studio-engine/src/index.ts` | Public barrel exports for `@wechatsync/studio-engine` |
| `packages/cli/src/studio/index.ts`, `auth.ts`, `login-playwright.ts` | `wechatsync studio` CLI subcommands (`init`, `auth`, `worker`, `schedule`) + Playwright visible login helper |
| `packages/mcp-server/src/studio-tools.ts`, `src/index.ts` | 8 new MCP studio tools decoupled from Chrome Extension bridge guard |
| `skills/style-extractor/SKILL.md`, `skills/content-studio/SKILL.md`, `.claude-plugin/plugin.json` | Claude Code conversational skills & plugin manifest registration |

---

### Task 1: Studio Engine Scaffold, Config Schemas & Encrypted Account Vault

**Files:**
- Create: `packages/studio-engine/package.json`
- Create: `packages/studio-engine/tsconfig.json`
- Create: `packages/studio-engine/tsup.config.ts`
- Create: `packages/studio-engine/vitest.config.ts`
- Create: `packages/studio-engine/src/types.ts`
- Create: `packages/studio-engine/src/workspace.ts`
- Create: `packages/studio-engine/src/vault.ts`
- Modify: `package.json:9-21` (add `build:studio` script)
- Test: `packages/studio-engine/src/__tests__/workspace-and-vault.test.ts`

**Interfaces:**
- Consumes: `@wechatsync/core` (`Cookie`, `SyncResult`, `AuthResult`)
- Produces:
  - `resolveStudioHome(override?: string): string`
  - `ensureStudioWorkspace(studioHome: string): Promise<StudioPaths>`
  - `loadAccountsConfig(studioHome: string): Promise<AccountDescriptor[]>`
  - `saveAccountsConfig(studioHome: string, accounts: AccountDescriptor[]): Promise<void>`
  - `loadRiskControlConfig(studioHome: string): Promise<RiskControlConfig>`
  - `loadRoutingPresets(studioHome: string): Promise<Record<string, RoutingPreset>>`
  - `loadSchedulesConfig(studioHome: string): Promise<ScheduleConfig[]>`
  - `saveSchedulesConfig(studioHome: string, schedules: ScheduleConfig[]): Promise<void>`
  - `readManifest(manifestPath: string): Promise<BatchManifest>`
  - `writeManifestAtomic(manifestPath: string, manifest: BatchManifest): Promise<void>`
  - `class AccountVault`: `save(accountId: string, secret: AccountSecret): Promise<void>`, `load(accountId: string): Promise<AccountSecret | null>`, `exportEncryptedBundle(accountId: string, passphrase: string): Promise<string>`, `importEncryptedBundle(bundleJson: string, passphrase: string): Promise<string>`
  - Exported types: `AccountDescriptor`, `AccountChannel` (`'wechat-official-api' | 'node-cookie' | 'extension-bridge'`), `AccountHealthStatus` (`'healthy' | 'expiring_soon' | 'expired' | 'paused_risk_control'`), `AccountSecret`, `RiskControlConfig`, `RoutingPreset`, `ScheduleConfig`, `BatchManifest`, `ManifestArticle`, `ManifestDispatchEntry`, `StudioPaths`.

- [ ] **Step 1: Scaffold `packages/studio-engine` config files and root `build:studio` script**

Create `packages/studio-engine/package.json` (name `@wechatsync/studio-engine`, `type: "module"`, deps `@wechatsync/core: workspace:*`, `zod`, `yaml`, `undici`, `marked`, `juice`, `linkedom`; devDeps `tsup`, `vitest`, `typescript`, `@types/node`), `tsconfig.json` extending root, `tsup.config.ts` (entries `index: src/index.ts` and `worker-entry: src/jobs/worker-entry.ts`, `format: ['esm']`, `dts: true`), and `vitest.config.ts`. Add `"build:studio": "yarn workspace @wechatsync/studio-engine build"` to root `package.json`, and run `yarn install`.

- [ ] **Step 2: Write failing tests for workspace bootstrapping, YAML config schemas, and encrypted `AccountVault`**

In `packages/studio-engine/src/__tests__/workspace-and-vault.test.ts`:
```ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ensureStudioWorkspace, loadAccountsConfig, saveAccountsConfig, loadRiskControlConfig, readManifest, writeManifestAtomic } from '../workspace'
import { AccountVault, VaultError } from '../vault'

describe('workspace & AccountVault', () => {
  // 1. ensureStudioWorkspace creates styles/, materials/, covers/default/, config/, vault/, state/locks/, state/jobs/, batches/, logs/
  // 2. loadRiskControlConfig returns spec defaults when file missing: minDelayMs=30000, maxDelayMs=180000, defaultDailyLimit=5, samePlatformConcurrency=1, crossPlatformConcurrency=3
  // 3. saveAccountsConfig + loadAccountsConfig preserves optional defaultAuthor, footerMarkdown, coverPool, proxyRef
  // 4. AccountVault.save + load round-trips cookies/appId/appSecret/userAgent and sets file mode 0o600
  // 5. Review Focus #1: missing CONTENT_STUDIO_VAULT_KEY throws VaultError mentioning 'CONTENT_STUDIO_VAULT_KEY'; corrupted ciphertext throws VaultError naming the account vault file path (not raw OpenSSL error)
  // 6. exportEncryptedBundle + importEncryptedBundle transfers secret cleanly with passphrase and rejects wrong passphrase
  // 7. writeManifestAtomic + readManifest round-trips BatchManifest with dispatch entries
})
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `yarn workspace @wechatsync/studio-engine test --run src/__tests__/workspace-and-vault.test.ts`
Expected: FAIL (modules `../workspace` and `../vault` do not exist).

- [ ] **Step 4: Implement `types.ts`, `workspace.ts`, and `vault.ts`**

- `packages/studio-engine/src/types.ts`: Define Zod schemas & TS types for all configs, `AccountSecret` (`{ type: 'official-api', appId, appSecret, proxyUrl? } | { type: 'cookie', cookies: Cookie[], userAgent: string, acceptLanguage?: string, proxyUrl?: string }`), and `BatchManifest` (`batchId`, `createdAt`, `style`, `articles: ManifestArticle[]`, `dispatches: ManifestDispatchEntry[]`).
- `packages/studio-engine/src/workspace.ts`: Implement `resolveStudioHome`, `ensureStudioWorkspace`, atomic write (`writeFile(tmp)` + `rename`), YAML config loaders with spec defaults.
- `packages/studio-engine/src/vault.ts`: Implement `AccountVault` using Node `crypto` AES-256-GCM (`scryptSync` with random 16-byte salt + 12-byte IV + authTag), writing `mode: 0o600`. Throw `VaultError(code, message)` when `masterKey` is empty or decryption/JSON parsing fails, always including the exact file path and recovery hint.

- [ ] **Step 5: Run tests and typecheck to verify Task 1 passes**

Run: `yarn workspace @wechatsync/studio-engine test --run src/__tests__/workspace-and-vault.test.ts && yarn workspace @wechatsync/studio-engine typecheck`
Expected: PASS (all 7 test cases pass, 0 TS errors).

- [ ] **Step 6: Commit Task 1**

```bash
git add package.json packages/studio-engine
git commit -m "feat(studio-engine): scaffold package with config schemas and encrypted account vault"
```

---

### Task 2: Headless `NodeRuntime` & 19-Adapter Registry

**Files:**
- Create: `packages/studio-engine/src/runtime/node-runtime.ts`
- Create: `packages/studio-engine/src/runtime/adapter-factory.ts`
- Test: `packages/studio-engine/src/__tests__/node-runtime.test.ts`

**Interfaces:**
- Consumes: `@wechatsync/core` (`RuntimeInterface`, `Cookie`, `HeaderRule`, `PlatformAdapter`, all 19 platform adapter classes); `AccountSecret` from Task 1.
- Produces:
  - `class NodeRuntime implements RuntimeInterface` (constructor `(options: NodeRuntimeOptions)` where `NodeRuntimeOptions = { accountId: string; cookies: Cookie[]; userAgent: string; acceptLanguage?: string; proxyUrl?: string; timeoutMs?: number; onCookiesUpdated?: (cookies: Cookie[]) => Promise<void> | void; fetchImpl?: typeof fetch }`)
  - `exportCookies(): Cookie[]` on `NodeRuntime`
  - `SUPPORTED_NODE_PLATFORMS: readonly string[]` (exact 19 open-source IDs)
  - `createNodeAdapter(platform: string, runtime: NodeRuntime): Promise<PlatformAdapter>`

- [ ] **Step 1: Write failing tests for `NodeRuntime` isolation, header rules, DOM, and 19-adapter registry**

In `packages/studio-engine/src/__tests__/node-runtime.test.ts`:
```ts
describe('NodeRuntime & adapter-factory', () => {
  // 1. Two concurrent NodeRuntime instances (acct-a, acct-b) for zhihu.com send strictly their own Cookie header and never leak across instances
  // 2. Response Set-Cookie updates only that runtime's jar, overwrites existing cookie with same name+domain, and invokes onCookiesUpdated
  // 3. headerRules.add({ urlFilter: '*://zhuanlan.zhihu.com/*', headers: { Origin: 'https://zhuanlan.zhihu.com', Referer: 'https://zhuanlan.zhihu.com/' } }) injects headers on matching URLs only, preserves account userAgent, and stops injecting after headerRules.remove(id)
  // 4. dom.parseHTML + querySelector + querySelectorAll + getTextContent + getInnerHTML work via linkedom
  // 5. createNodeAdapter instantiates and initializes all 19 open-source platform IDs (weixin, zhihu, juejin, csdn, weibo, bilibili, baijiahao, yuque, douban, sohu, xueqiu, woshipm, 51cto, imooc, oschina, segmentfault, cnblogs, eastmoney, aliyun) and rejects unsupported IDs cleanly
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `yarn workspace @wechatsync/studio-engine test --run src/__tests__/node-runtime.test.ts`
Expected: FAIL (modules do not exist).

- [ ] **Step 3: Implement `node-runtime.ts` and `adapter-factory.ts`**

- `packages/studio-engine/src/runtime/node-runtime.ts`:
  - Maintain per-instance `Map<string, Cookie>` keyed by `${domain}|${path}|${name}` with proper subdomain suffix matching (`.zhihu.com` matches `zhuanlan.zhihu.com`) and expiry filtering.
  - Convert Chrome-style wildcard `urlFilter` (`*://*.example.com/*`, `||example.com/`) to a safe matcher; merge matched `headerRules` + pinned `User-Agent` + `Accept-Language` + serialized `Cookie` header without clobbering explicit adapter headers.
  - When `proxyUrl` is set and `fetchImpl` is not overridden, attach `undici`'s `ProxyAgent` as dispatcher; apply `AbortController` timeout (default 30s).
  - Capture `response.headers.getSetCookie()` (Node 20+ standard), merge into instance jar, and call `onCookiesUpdated`.
  - Implement `dom` via `linkedom`'s `parseHTML`, and per-instance `storage` / `session` maps.
- `packages/studio-engine/src/runtime/adapter-factory.ts`:
  - Map all 19 exported `@wechatsync/core` adapter classes (`DoubanAdapter`, `XueqiuAdapter`, `SohuAdapter`, `WoshipmAdapter`, `ZhihuAdapter`, `JuejinAdapter`, `CSDNAdapter`, `WeiboAdapter`, `BilibiliAdapter`, `BaijiahaoAdapter`, `YuqueAdapter`, `WeixinAdapter`, `Cto51Adapter`, `ImoocAdapter`, `OschinaAdapter`, `SegmentfaultAdapter`, `CnblogsAdapter`, `EastmoneyAdapter`, `AliyunAdapter`), construct and `await adapter.init(runtime)`.

- [ ] **Step 4: Run tests and typecheck to verify Task 2 passes**

Run: `yarn workspace @wechatsync/studio-engine test --run src/__tests__/node-runtime.test.ts && yarn workspace @wechatsync/studio-engine typecheck`
Expected: PASS.

- [ ] **Step 5: Commit Task 2**

```bash
git add packages/studio-engine/src/runtime packages/studio-engine/src/__tests__/node-runtime.test.ts
git commit -m "feat(studio-engine): implement isolated NodeRuntime and 19-adapter registry"
```

---

### Task 3: Tier 1 WeChat Official Account Draft API & Cover Pool Rotation

**Files:**
- Create: `packages/studio-engine/src/channels/cover-pool.ts`
- Create: `packages/studio-engine/src/channels/wechat-html.ts`
- Create: `packages/studio-engine/src/channels/wechat-official-api.ts`
- Test: `packages/studio-engine/src/__tests__/wechat-official-channel.test.ts`

**Interfaces:**
- Consumes: `StudioPaths`, `AccountDescriptor`, `AccountSecret` (Task 1); `@wechatsync/core` (`Article`, `AuthResult`, `SyncResult`).
- Produces:
  - `class CoverPoolResolver`: `resolveCover(params: { articleDir?: string; explicitCover?: string; accountId: string; style?: string; coverPoolDir?: string; peekOnly?: boolean }): Promise<string>` (returns absolute file path or URL; `peekOnly: true` for dry-run planning without advancing cursor)
  - `renderWechatHtml(markdown: string, options?: { footerMarkdown?: string; articleDir?: string; maxImageBytes?: number }): Promise<{ html: string; localImages: Array<{ rawSrc: string; absPath: string }> }>`
  - `class WechatOfficialApiChannel`: `constructor(options: { account: AccountDescriptor; appId: string; appSecret: string; coverResolver: CoverPoolResolver; fetchImpl?: typeof fetch; proxyUrl?: string })`, `checkAuth(): Promise<AuthResult>`, `publishDraft(article: Article, ctx: { articleDir?: string; style?: string }): Promise<SyncResult>`

- [ ] **Step 1: Write failing tests for cover pool rotation, WeChat HTML + image validation, and Official Draft API**

In `packages/studio-engine/src/__tests__/wechat-official-channel.test.ts`:
```ts
describe('CoverPoolResolver & WechatOfficialApiChannel', () => {
  // 1. Cover priority: explicitCover > articleDir/cover.png > covers/by-account/<id>/ > covers/by-style/<style>/ > covers/default/
  // 2. Rotation cursor persists across CoverPoolResolver instances and wraps around (img1 -> img2 -> img1); peekOnly=true does NOT advance cursor
  // 3. Empty cover pool throws actionable error mentioning covers/default/
  // 4. Review Focus #3: renderWechatHtml throws actionable error naming exact path when local markdown image is missing OR exceeds 10MB (10 * 1024 * 1024), before any API call is made
  // 5. WechatOfficialApiChannel caches access_token across calls, uploads cover via material/add_material?type=image to get thumb_media_id, uploads inline local image via media/uploadimg, appends account.footerMarkdown, sets author=account.defaultAuthor, posts to draft/add and returns { success: true, draftOnly: true, postId: media_id }
  // 6. WeChat errcode 40164 (invalid IP whitelist) returns clear error instructing user to whitelist egress IP in mp.weixin.qq.com
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `yarn workspace @wechatsync/studio-engine test --run src/__tests__/wechat-official-channel.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `cover-pool.ts`, `wechat-html.ts`, and `wechat-official-api.ts`**

- `cover-pool.ts`: Support `.jpg`, `.jpeg`, `.png`, `.webp` sorted lexicographically per directory; persist `Record<string, number>` cursor map atomically in `state/cover-cursors.json`.
- `wechat-html.ts`: Append `footerMarkdown` if provided, extract and validate local image references (exists + size <= `maxImageBytes` default `10 * 1024 * 1024`), render Markdown via `marked` + clean WeChat CSS inlined via `juice`.
- `wechat-official-api.ts`: Implement `https://api.weixin.qq.com/cgi-bin/token`, `cgi-bin/material/add_material?type=image`, `cgi-bin/media/uploadimg`, and `cgi-bin/draft/add` (multipart/form-data via standard `FormData` + `Blob`). Map common WeChat `errcode`s (`40164` IP whitelist, `40001`/`40125` invalid credentials, `45009` quota limit) to actionable messages.

- [ ] **Step 4: Run tests and typecheck to verify Task 3 passes**

Run: `yarn workspace @wechatsync/studio-engine test --run src/__tests__/wechat-official-channel.test.ts && yarn workspace @wechatsync/studio-engine typecheck`
Expected: PASS.

- [ ] **Step 5: Commit Task 3**

```bash
git add packages/studio-engine/src/channels packages/studio-engine/src/__tests__/wechat-official-channel.test.ts
git commit -m "feat(studio-engine): add WeChat Official Account draft API and cover pool rotation"
```

---

### Task 4: Risk-Control Guard, Distribution Planner & Idempotent Batch Dispatcher

**Files:**
- Create: `packages/studio-engine/src/dispatch/risk-control.ts`
- Create: `packages/studio-engine/src/dispatch/planner.ts`
- Create: `packages/studio-engine/src/dispatch/dispatcher.ts`
- Test: `packages/studio-engine/src/__tests__/dispatch-engine.test.ts`

**Interfaces:**
- Consumes: `workspace.ts`, `vault.ts` (Task 1); `NodeRuntime`, `createNodeAdapter` (Task 2); `CoverPoolResolver`, `WechatOfficialApiChannel` (Task 3).
- Produces:
  - `classifyRiskSignal(error: unknown, httpStatus?: number): { isRiskControl: boolean; isAuthExpired: boolean; reason: string }`
  - `class RiskControlStore`: `getAccountState(accountId: string)`, `markPaused(accountId: string, reason: string)`, `markExpired(accountId: string, reason: string)`, `resumeAccount(accountId: string)`, `getTodayCount(accountId: string)`, `incrementTodayCount(accountId: string)`, `acquireAccountLock(accountId: string): Promise<() => Promise<void>>`
  - `checkAccountsHealth(studioHome: string, accountIds?: string[]): Promise<Array<{ accountId: string; platform: string; status: AccountHealthStatus; reason?: string; username?: string }>>` (verifies `wechat-official-api` via `WechatOfficialApiChannel.checkAuth()`, `node-cookie` via `NodeRuntime` + `adapter.checkAuth()` plus cookie expiry check `< 24h => 'expiring_soon'`, and respects existing `paused_risk_control`)
  - `planBatchDistribution(params: { studioHome: string; batchId: string; routingOverrides?: Record<string, string[]>; allowDuplicateOnSamePlatform?: boolean; retryFailedOnly?: boolean }): Promise<DistributionPlan>`
  - `class BatchDispatcher`: `execute(params: { studioHome: string; batchId: string; plan: DistributionPlan; shouldCancel?: () => Promise<boolean>; onProgress?: (progress: DispatchProgress) => Promise<void> | void; sleepImpl?: (ms: number) => Promise<void>; rngImpl?: () => number }): Promise<BatchExecutionSummary>`

- [ ] **Step 1: Write failing tests covering planning, one-article-one-account, circuit breaker, locks, and idempotent retries**

In `packages/studio-engine/src/__tests__/dispatch-engine.test.ts`:
```ts
describe('RiskControlStore, Planner & BatchDispatcher', () => {
  // 1. planBatchDistribution rejects routing the same articleId to two accounts of the same platform ('weixin') unless allowDuplicateOnSamePlatform=true; allows same article across different platforms ('weixin' + 'zhihu')
  // 2. planBatchDistribution blocks when a wechat-official-api target has no cover and cover pool is empty, and flags accounts exceeding dailyLimit or in paused_risk_control
  // 3. Review Focus #4: partial batch retry skips (articleId, accountId) already 'synced' with matching contentHash, re-runs failed items, AND re-runs a previously 'synced' article whose markdown file was edited (contentHash changed)
  // 4. Same-platform dispatches run strictly serially with injected sleepImpl receiving delays within [minDelayMs, maxDelayMs]
  // 5. Circuit breaker: when acct-1 fails with HTTP 403 / '触发人机验证' / 'captcha', acct-1 immediately becomes 'paused_risk_control' with zero retries, its remaining entries in the batch become 'skipped_risk_control', and healthy acct-2 completes normally
  // 6. Review Focus #2: acquireAccountLock reclaims a stale lock file whose recorded PID is dead (e.g. 999999), while rejecting/waiting on an active lock held by current process
  // 7. shouldCancel returning true stops further dispatches cleanly while preserving already-synced entries in manifest.json
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `yarn workspace @wechatsync/studio-engine test --run src/__tests__/dispatch-engine.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `risk-control.ts`, `planner.ts`, and `dispatcher.ts`**

- `risk-control.ts`:
  - Classify HTTP `401`/`403`/`429` or message matching `/验证|captcha|风控|频繁|冻结|滑块|异常访问|forbidden/i` as risk-control/auth signals.
  - Lock file (`state/locks/<accountId>.lock`) stores JSON `{ pid, createdAt }` created with `O_CREAT | O_EXCL`; on `EEXIST`, verify liveness via `process.kill(pid, 0)` (reclaim if `ESRCH`).
  - Daily counters keyed by `YYYY-MM-DD` local date in `state/daily-counters.json`.
- `planner.ts`:
  - Compute SHA-256 `contentHash` of each article's markdown file; check `manifest.dispatches` for idempotent skip; check one-article-one-account per platform; check `CoverPoolResolver.resolveCover({ peekOnly: true })` for `wechat-official-api`; compute ETA from same-platform serial count × midpoint delay.
- `dispatcher.ts`:
  - Group planned tasks by `platform`; run platform queues concurrently up to `crossPlatformConcurrency` (default 3) while executing tasks within each platform strictly serially (`samePlatformConcurrency = 1`) with random jitter between tasks.
  - For `node-cookie` accounts, append optional `footerMarkdown` if set, instantiate `NodeRuntime` (persisting updated cookies back to `AccountVault` on `Set-Cookie`), and run `adapter.publish(article, { draftOnly: true })`.
  - Persist `manifest.json` atomically after every single dispatch item.

- [ ] **Step 4: Run tests and typecheck to verify Task 4 passes**

Run: `yarn workspace @wechatsync/studio-engine test --run src/__tests__/dispatch-engine.test.ts && yarn workspace @wechatsync/studio-engine typecheck`
Expected: PASS.

- [ ] **Step 5: Commit Task 4**

```bash
git add packages/studio-engine/src/dispatch packages/studio-engine/src/__tests__/dispatch-engine.test.ts
git commit -m "feat(studio-engine): add distribution planner, risk-control circuit breaker, and idempotent dispatcher"
```

---

### Task 5: Detached Background Job Manager & Two-Phase Scheduled Automation

**Files:**
- Create: `packages/studio-engine/src/jobs/job-manager.ts`
- Create: `packages/studio-engine/src/jobs/worker-entry.ts`
- Create: `packages/studio-engine/src/scheduler/runner.ts`
- Create: `packages/studio-engine/src/scheduler/host-sync.ts`
- Create: `packages/studio-engine/src/index.ts`
- Test: `packages/studio-engine/src/__tests__/jobs-and-scheduler.test.ts`

**Interfaces:**
- Consumes: `workspace.ts`, `vault.ts` (Task 1); `RiskControlStore`, `checkAccountsHealth`, `planBatchDistribution`, `BatchDispatcher` (Task 4).
- Produces:
  - `class JobManager`: `enqueueBatchJob(params): Promise<JobRecord>`, `getJobStatus(studioHome: string, idOrBatchId: string): Promise<JobRecord | null>`, `cancelJob(studioHome: string, jobId: string): Promise<JobRecord>`
  - `runScheduledJob(params: { studioHome: string; scheduleId: string; skipJitter?: boolean; invokeClaude?: (prompt: string, cwd: string) => Promise<{ batchId: string; exitCode: number }>; notifyWebhook?: (url: string, payload: unknown) => Promise<void> }): Promise<ScheduleRunResult>`
  - `renderLaunchdPlist(schedule: ScheduleConfig, cliBinPath: string, studioHome: string): string`
  - `renderCrontabBlock(schedules: ScheduleConfig[], cliBinPath: string, studioHome: string): string`
  - `syncHostSchedules(studioHome: string, cliBinPath: string, options?: { dryRun?: boolean; platform?: NodeJS.Platform }): Promise<{ applied: string[]; preview: string }>`

- [ ] **Step 1: Write failing tests for job lifecycle, two-phase scheduler, and host schedule rendering**

In `packages/studio-engine/src/__tests__/jobs-and-scheduler.test.ts`:
```ts
describe('JobManager & Two-Phase Scheduler', () => {
  // 1. enqueueBatchJob writes state/jobs/<jobId>.json with status='queued' and returns immediately without blocking; getJobStatus retrieves by jobId or batchId; cancelJob sets cancelRequested=true
  // 2. runScheduledJob pre-flight: when ALL target accounts for a schedule are expired or paused_risk_control, invokeClaude is NEVER called (0 invocations), log report is written, and webhook receives alert
  // 3. runScheduledJob with mode='generate_only' invokes Phase 1 (claude -p), skips Phase 2 dispatch, and writes Markdown summary report to logs/
  // 4. runScheduledJob with mode='auto_draft' invokes Phase 1 (claude -p exits) and then runs Phase 2 deterministic BatchDispatcher, writing draft URLs to logs/ and firing optional webhook
  // 5. renderLaunchdPlist produces valid macOS LaunchAgent XML with StartCalendarInterval derived from cron expression and CONTENT_STUDIO_HOME env
  // 6. renderCrontabBlock produces idempotent '# BEGIN content-studio' ... '# END content-studio' block containing only enabled schedules
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `yarn workspace @wechatsync/studio-engine test --run src/__tests__/jobs-and-scheduler.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `job-manager.ts`, `worker-entry.ts`, `runner.ts`, `host-sync.ts`, and `src/index.ts`**

- `job-manager.ts`: Persist `JobRecord` in `state/jobs/<jobId>.json`. Spawn `process.execPath` running compiled `worker-entry.js` with `detached: true, stdio: 'ignore'` and `child.unref()` (allow injectable `spawnImpl` for unit tests).
- `worker-entry.ts`: Read `--studio-home` and `--job-id`, mark job `running`, run `BatchDispatcher.execute` polling `jobRecord.cancelRequested` between items, update progress after each item, mark `completed` / `cancelled` / `failed`.
- `runner.ts`: Apply `jitterMinutes` sleep (unless `skipJitter`), check health of target accounts (skip Phase 1 if none healthy), build structured prompt instructing `claude -p` to run `content-studio` writing + self-check + write `batches/<batchId>/manifest.json` and exit, then conditionally execute Phase 2 `BatchDispatcher` and post summary to `logs/schedule-<id>-<timestamp>.md` + optional webhook.
- `host-sync.ts`: Parse 5-field cron into `launchd` `StartCalendarInterval` (macOS) or update managed crontab block (Linux); `dryRun: true` returns preview without modifying host.
- `src/index.ts`: Export all public APIs from Tasks 1–5.

- [ ] **Step 4: Run full `studio-engine` tests, typecheck, and build**

Run: `yarn workspace @wechatsync/studio-engine test --run && yarn workspace @wechatsync/studio-engine typecheck && yarn build:studio`
Expected: PASS, `packages/studio-engine/dist/index.js` and `dist/worker-entry.js` generated.

- [ ] **Step 5: Commit Task 5**

```bash
git add packages/studio-engine/src/jobs packages/studio-engine/src/scheduler packages/studio-engine/src/index.ts packages/studio-engine/src/__tests__/jobs-and-scheduler.test.ts
git commit -m "feat(studio-engine): add detached job manager and two-phase scheduled automation"
```

---

### Task 6: Playwright Login Helper & `wechatsync studio` CLI Subcommands

**Files:**
- Create: `packages/cli/src/studio/index.ts`
- Create: `packages/cli/src/studio/login-playwright.ts`
- Modify: `packages/cli/package.json` (add `@wechatsync/studio-engine: workspace:*` and optional/peer `playwright`)
- Modify: `packages/cli/src/index.ts:790-810` (register `registerStudioCommands(program)`)
- Test: `packages/cli/src/__tests__/studio-cli.test.ts`

**Interfaces:**
- Consumes: `@wechatsync/studio-engine` (`ensureStudioWorkspace`, `AccountVault`, `RiskControlStore`, `loadAccountsConfig`, `saveAccountsConfig`, `runScheduledJob`, `syncHostSchedules`, `JobManager`).
- Produces:
  - `registerStudioCommands(program: Command): void` adding:
    - `wechatsync studio init [--home <dir>] [--import-skills <dir>]`
    - `wechatsync studio auth add-official <account-id> --alias <name> --app-id <id> --app-secret <secret>`
    - `wechatsync studio auth login <account-id> --platform <platform> [--alias <name>] [--proxy <url>]`
    - `wechatsync studio auth export <account-id> --out <file> --passphrase <pass>`
    - `wechatsync studio auth import <file> --passphrase <pass>`
    - `wechatsync studio auth health [--account <id>]`
    - `wechatsync studio auth resume <account-id>`
    - `wechatsync studio schedule sync [--dry-run]`
    - `wechatsync studio schedule run <schedule-id> [--no-jitter]`
  - `captureSessionWithPlaywright(options: { loginUrl: string; domains: string[]; launchBrowser?: ... }): Promise<{ cookies: Cookie[]; userAgent: string }>`

- [ ] **Step 1: Write failing tests for studio CLI actions and Playwright cookie+UA capture**

In `packages/cli/src/__tests__/studio-cli.test.ts`:
```ts
describe('wechatsync studio CLI', () => {
  // 1. studio init creates <CONTENT_STUDIO_HOME> directories, starter YAML files, and links/copies existing skills from --import-skills without overwriting existing configs
  // 2. auth add-official stores encrypted AppID/AppSecret in vault and registers account with channel='wechat-official-api' in accounts.yaml (no plaintext secret in YAML)
  // 3. captureSessionWithPlaywright uses mocked visible browser context, waits for confirmation callback, extracts matching domain cookies + navigator.userAgent, and closes browser cleanly
  // 4. auth export -> auth import transfers encrypted credentials cleanly into a second studioHome
  // 5. auth resume clears paused_risk_control state for the target account
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `yarn workspace @wechatsync/cli test --run src/__tests__/studio-cli.test.ts` (add `"test": "vitest"` script and `vitest` devDep in `packages/cli/package.json`).
Expected: FAIL.

- [ ] **Step 3: Implement `packages/cli/src/studio/login-playwright.ts`, `packages/cli/src/studio/index.ts`, and wire into `packages/cli/src/index.ts`**

- `login-playwright.ts`: Dynamically import `playwright` (throw helpful install message `npx playwright install chromium` if missing); launch `chromium.launch({ headless: false })`, navigate to platform login URL, wait for user Enter in terminal, extract `context.cookies()` + `page.evaluate(() => navigator.userAgent)`.
- `studio/index.ts`: Implement all subcommands delegating to `@wechatsync/studio-engine`, ensuring zero plaintext secrets are ever written into YAML configs or stdout logs.
- `packages/cli/src/index.ts`: Call `registerStudioCommands(program)` without modifying any existing `sync`, `platforms`, `auth`, or `extract` command behavior.

- [ ] **Step 4: Run CLI tests and build**

Run: `yarn workspace @wechatsync/cli test --run && yarn build:cli`
Expected: PASS, `packages/cli/dist/index.js` built cleanly.

- [ ] **Step 5: Commit Task 6**

```bash
git add packages/cli
git commit -m "feat(cli): add studio init, Playwright login helper, vault import/export, and schedule commands"
```

---

### Task 7: Upgraded MCP Server with 8 Studio Tools (Headless-First)

**Files:**
- Create: `packages/mcp-server/src/studio-tools.ts`
- Modify: `packages/mcp-server/package.json` (add `@wechatsync/studio-engine: workspace:*`, `vitest` test script)
- Modify: `packages/mcp-server/src/index.ts:47-247` (register 8 studio tools and route them BEFORE `bridge.isConnected()` check)
- Test: `packages/mcp-server/src/__tests__/studio-tools.test.ts`

**Interfaces:**
- Consumes: `@wechatsync/studio-engine` (`resolveStudioHome`, `loadAccountsConfig`, `loadSchedulesConfig`, `saveSchedulesConfig`, `RiskControlStore`, `checkAccountsHealth`, `planBatchDistribution`, `JobManager`, `runScheduledJob`, `syncHostSchedules`).
- Produces:
  - `STUDIO_TOOL_DEFINITIONS`: MCP tool schemas for `list_accounts`, `check_accounts_health`, `list_styles_and_materials`, `plan_batch_distribution`, `execute_batch_sync`, `get_batch_status`, `cancel_batch`, `manage_schedules`
  - `isStudioTool(name: string): boolean`
  - `handleStudioToolCall(name: string, args: Record<string, unknown>, studioHome?: string): Promise<unknown>`

- [ ] **Step 1: Write failing tests for all 8 studio MCP tools and headless bridge independence**

In `packages/mcp-server/src/__tests__/studio-tools.test.ts`:
```ts
describe('MCP Studio Tools', () => {
  // 1. Review Focus #5: All 8 studio tools execute cleanly when Chrome Extension bridge is disconnected (isConnected() === false), while legacy 'sync_article' still returns isError=true with extension-not-connected message
  // 2. list_accounts returns accounts merged with health status and todayCount/dailyLimit (never exposes secrets)
  // 3. list_styles_and_materials discovers styles/*/SKILL.md (and compatible workspace skills), materials/*, and cover pool counts
  // 4. plan_batch_distribution returns dry-run plan including one-article-one-account validation errors and cover checks
  // 5. execute_batch_sync -> get_batch_status -> cancel_batch delegates cleanly to JobManager and returns jobId immediately
  // 6. manage_schedules supports action: 'list' | 'upsert' | 'pause' | 'enable' | 'sync' | 'run' and persists schedules.yaml
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `yarn workspace @wechatsync/mcp-server test --run src/__tests__/studio-tools.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `packages/mcp-server/src/studio-tools.ts` and wire into `packages/mcp-server/src/index.ts`**

- Export `createServer()` (or tool-dispatch helper) so tests can verify routing cleanly.
- In `CallToolRequestSchema` handler in `packages/mcp-server/src/index.ts`: check `if (isStudioTool(name))` FIRST and handle via `handleStudioToolCall` without requiring `bridge.isConnected()`; keep legacy tools behind `if (!bridge.isConnected())` untouched.

- [ ] **Step 4: Run MCP Server tests and build**

Run: `yarn workspace @wechatsync/mcp-server test --run && yarn build:mcp`
Expected: PASS.

- [ ] **Step 5: Commit Task 7**

```bash
git add packages/mcp-server
git commit -m "feat(mcp-server): expose 8 headless multi-account studio MCP tools"
```

---

### Task 8: Claude Code Skills (`style-extractor`, `content-studio`), Plugin Manifest & E2E Verification

**Files:**
- Create: `skills/style-extractor/SKILL.md`
- Create: `skills/content-studio/SKILL.md`
- Modify: `.claude-plugin/plugin.json` (update description & keywords to reflect multi-account studio skills; `./skills/` already auto-loads all sub-skills)
- Create: `docs/studio-quickstart.md` (concise setup guide: `CONTENT_STUDIO_HOME`, `CONTENT_STUDIO_VAULT_KEY`, `wechatsync studio init`, `claude mcp add`, adding accounts, cover pool, schedules)
- Test: `packages/studio-engine/src/__tests__/e2e-studio-flow.test.ts`

**Interfaces:**
- Consumes: All 8 MCP tools from Task 7; `<CONTENT_STUDIO_HOME>` directory layout from Task 1.
- Produces:
  - `skills/style-extractor/SKILL.md`: Conversational workflow turning 1–N reference articles (path, pasted text, or URL) into `styles/<style-name>/SKILL.md` + `style-profile.yaml` + `examples/` with 1-paragraph sample preview & user approval gate.
  - `skills/content-studio/SKILL.md`: Master conversational workflow orchestrating `list_styles_and_materials` & `list_accounts` → decoupled `Style × Material × WebSearch` selection → interactive questioning for any missing inputs → duplicate-topic scan across `batches/` → same-platform one-article-one-account batch generation into `batches/<batch-id>/manifest.json` → review table + targeted edits (or auto self-check in `auto_draft`) → `plan_batch_distribution` → `execute_batch_sync` → `get_batch_status` & `manage_schedules`.

- [ ] **Step 1: Write the E2E integration test verifying the full multi-account workflow**

In `packages/studio-engine/src/__tests__/e2e-studio-flow.test.ts`:
```ts
describe('End-to-End Studio Workflow', () => {
  // Simulates a complete batch:
  // 1. Bootstrap studioHome with 2 WeChat Official API accounts (wx-1, wx-2), 1 NodeRuntime CSDN account (csdn-1), 2 default cover images, 1 style skill
  // 2. Write 2 markdown articles into batches/batch-e2e/ (one text-only relying on cover pool rotation, one with local image) + manifest.json mapping art-1 -> [wx-1, csdn-1] and art-2 -> [wx-2]
  // 3. Call planBatchDistribution -> passes one-article-one-account and cover pool checks
  // 4. Execute BatchDispatcher with mocked HTTP endpoints -> wx-1 and wx-2 receive DIFFERENT rotated covers and both save drafts; csdn-1 saves draft with isolated cookie
  // 5. Re-run planBatchDistribution on same batch -> 0 pending tasks (100% idempotent)
})
```

- [ ] **Step 2: Author `skills/style-extractor/SKILL.md`, `skills/content-studio/SKILL.md`, update `.claude-plugin/plugin.json`, and write `docs/studio-quickstart.md`**

Ensure `content-studio/SKILL.md` explicitly:
- Discovers both `<CONTENT_STUDIO_HOME>/styles/` and existing local workspace skills (such as `micro-scenario-promo-writing`).
- Asks interactively whenever style, count, material/web-search choice, target accounts/preset, or review-vs-auto mode is missing.
- Enforces same-platform one-article-one-account by generating distinct angles/topics per same-platform account.
- Never silently skips review unless explicitly instructed or invoked in scheduled `auto_draft` mode.

- [ ] **Step 3: Run full verification suite across all modified/new packages**

Run: `yarn build:core && yarn build:studio && yarn build:mcp && yarn build:cli && yarn workspace @wechatsync/studio-engine test --run && yarn workspace @wechatsync/mcp-server test --run && yarn workspace @wechatsync/cli test --run && yarn workspace @wechatsync/studio-engine typecheck`
Expected: All builds, typechecks, and tests (unit + E2E) PASS with zero errors.

- [ ] **Step 4: Commit Task 8**

```bash
git add skills/style-extractor skills/content-studio .claude-plugin/plugin.json docs/studio-quickstart.md packages/studio-engine/src/__tests__/e2e-studio-flow.test.ts
git commit -m "feat(skills): add style-extractor and content-studio skills with E2E verification"
```
