# Agent-Driven Multi-Account Content Studio (Wechatsync 改造设计)

> 日期：2026-11-26
> 项目规模：完整项目级改造（跨发布引擎、多账号凭证与防风控、MCP/CLI 工具层、Claude Code Skill 体系与两阶段定时自动化）
> 仓库基准：`/Users/leo/files/批量文字写作/Wechatsync`（分支 `v2`）

---

## 1. 意图与背景（Intent & Why）

用户已经具备基于 Claude Code Skill 批量生成推广/自媒体文章的能力（例如 `micro-scenario-promo-writing`），但当前写作、风格沉淀、账号管理与多平台分发完全割裂：

- **写作侧**：每种风格靠手工维护 Skill，无法通过丢入范文快速沉淀新风格；风格、本地素材、网络搜索尚未以标准方式解耦搭配，无法一键切换风格批量产文。
- **分发侧**：Wechatsync 现有能力绑定在桌面 Chrome 扩展上，且 [ws-bridge.ts](../../../packages/mcp-server/src/ws-bridge.ts) 只允许连接单一浏览器实例——既无法支持单平台 10+ 矩阵多账号隔离分发，也无法脱离桌面浏览器在服务器后台持续无人值守定时运行。
- **体验侧**：用户希望全程通过 **Claude Code 对话** 驱动整个内容生产与分发闭环：提前配置好各平台多账号后，用自然语言下达要求（如指定风格、素材、是否联网搜索、哪些文章组合发到哪些账号、是否先审查），信息不全时由 Agent 主动互动追问补齐；并且支持配置好规则后按周期自动定时产文与分发。

---

## 2. 目标、非目标与反目标

### 目标（Goals）
1. **全程 Claude Code 对话驱动**：写作、范文提炼风格、审查修改、多账号批量分发、账号体检、定时任务配置均通过 Claude Code 自然语言 + Skill + MCP 完成；入参缺失时 Agent 主动互动询问，绝不静默瞎猜账号或风格。
2. **解耦可组合的批量写作体系**：
   - 风格（Skill）：每个风格是一个独立 Skill，可手调，也可通过输入范文自动提炼成新风格 Skill，随时切换。
   - 素材（本地资料库）与网络搜索（按需开关）：与风格完全解耦，自由组合后批量产文。
   - 审查与免审双模式：日常对话默认产出批次清单供人工审查修改后再发；显式指定免审或定时任务触发时自动过质量自检后直接推草稿箱。
3. **同机无头多账号批量分发（基于 Wechatsync 改造 + 开源拼装）**：
   - 全平台统一以**推送到对应账号草稿箱**为交付终点，最大化复用 Wechatsync 现有 19 个开源适配器，并保持低风控。
   - 支持单平台 10+ 账号隔离与路由（例如多个微信公众号、多个 CSDN/知乎号），可部署在本机 Mac 或 Linux 服务器同机无人值守运行。
   - 遵循同平台「一文一号」防查重策略、无图文章默认封面图池轮换、以及批次异步执行与幂等防重账本。
4. **防风控与反机器人设计前置**：
   - 优先使用官方开放 API（微信公众号官方草稿箱 API），其次使用 Wechatsync 无头 `NodeRuntime` 单账号隔离会话，高敏账号保留真实浏览器回退通道。
   - 支持单账号独立固定 UA / Cookie / 可选代理、同平台串行错峰随机抖动、定时任务时间偏移、单账号每日上限、遇到人机验证或风控立即熔断暂停并告警（绝不死循环重试或绕过验证码）。
5. **持续定时自动化**：配置好「周期 + 风格 + 素材/搜索策略 + 账号路由矩阵」后，可按计划无人值守两阶段执行（自动写文自检 → 后台错峰推草稿箱），跑完输出巡检报告与草稿链接汇总。

### 非目标（Non-Goals）
- **不做全平台强行自动公开发布上线**：主流程只推送至草稿箱（个人公众号群发需扫码、各平台正式发布需选分类/标签且易触发风控）。
- **不做「本地 Mac 对话 + 远程服务器执行」跨机拆分架构**：部署形态定为**同机运行**（全在本机 Mac，或直接 SSH 登录服务器在服务器内使用 Claude Code 对话），MCP 走本地 `stdio` 直接读写磁盘工作区。
- **不自研 Web 管理后台 UI**：交互入口为 Claude Code 对话，辅以少量必要的 CLI 辅助命令（如扫码登录录入凭证、同步系统定时任务、查看后台日志）。
- **不内置破解/绕过人机验证码（CAPTCHA）能力**：遇到人机验证、滑块、二次登录校验一律暂停对应账号并通知人工介入。
- **v1 不包含的扩展项（留待 v2）**：
  - 不修改 `packages/extension` 前端 UI 和多扩展 `profileId` 握手协议（现有单扩展桥接原样保持兼容，减少与上游 Wechatsync 的维护冲突）。
  - 不将 WordPress / Typecho / 博客园 MetaWeblog 搬迁进 `@wechatsync/core`，也不新增语雀 Open API 客户端。
  - 不在 v1 硬写 Wechatsync 私有子模块平台（小红书、头条、抖音、简书）的逆向适配器，仅预留统一的外部适配器插槽。

### 反目标（Anti-Goals：技术上能跑但依然算失败的情况）
- **串号发错账号**：A 账号的文章错推到 B 账号，或并发执行时 Cookie 串扰。
- **同平台重复搬运**：同一篇文章被意外分配到同一平台的多个矩阵号，触发平台查重/降权。
- **把矩阵号打进风控/封号**：多账号同秒并发齐发、云机房裸跑高频重试导致整批账号触发人机认证或封禁。
- **重复发文或长任务卡死**：批量任务中断重试时把已推送成功的文章再次重复写入草稿箱，或因错峰等待数小时导致 MCP 超时断连。
- **写作风格不可控**：提取或切换风格后变成千篇一律的 AI 腔，或丢失用户已有 Skill 的严格约束（如字数、禁用项、结构规范）。

---

## 3. 约束与现状盘点（Constraints & Existing Codebase Facts）

基于对 `/Users/leo/files/批量文字写作/Wechatsync` 和 `/Users/leo/files/批量文字写作/文章` 的代码核查：

1. **Wechatsync 开源适配器清单（19 个发布适配器）**：
   `packages/core/src/adapters/platforms/index.ts` 中公开导出：`weixin`, `zhihu`, `juejin`, `csdn`, `weibo`, `bilibili`, `baijiahao`, `yuque`, `douban`, `sohu`, `xueqiu`, `woshipm`, `51cto`, `imooc`, `oschina`, `segmentfault`, `cnblogs`, `eastmoney`, `aliyun`（另有 `zip-download` 仅用于浏览器下载）。
   - 这些发布适配器均继承自 `CodeAdapter`，不直接调用 `chrome.*`，仅依赖 `RuntimeInterface`（`fetch`, `cookies`, `getCookie`, `storage`, `session`, `headerRules`, `dom`）。
   - `@wechatsync/core` 已引入 `linkedom`、`marked`、`juice`、`remark`、`rehype`、`turndown`、`yaml`、`zod` 等 Node 友好依赖，且 `RuntimeInterface` 已预留 `type: 'node'` 与 `RuntimeConfig.cookies`。
2. **缺失平台说明**：`xiaohongshu`、`toutiao`、`douyin`、`jianshu`、`x` 等位于 `.gitmodules` 指向的私有仓库 `wechatsync-private-adapters`，开源克隆目录为空。
3. **平台认证与接口硬约束**：
   - **微信公众号官方草稿箱 API（`cgi-bin/draft/add`）**：支持 `AppID` + `AppSecret` + 出口 IP 白名单长期稳定推送草稿、无需扫码，但**严格要求每篇草稿必须携带有效的 `thumb_media_id`（永久封面素材）**，无封面会直接报错。
   - **个人未认证公众号与社区平台（知乎、掘金、CSDN 等）**：依赖浏览器登录态 Cookie，定期过期需人工补扫；云机房 IP 或高频突发请求容易触发风控。
4. **现有写作 Skill 兼容**：用户现有 [micro-scenario-promo-writing](../../../../文章/.agents/skills/micro-scenario-promo-writing/SKILL.md) 等 Skill 默认产出无图纯文字 Markdown，且必须能够直接作为「风格」接入，无需推倒重写。

---

## 4. 方案对比与选型（Approaches）

我们评估了三种可行路线，并排除了不满足「10+ 矩阵多账号 + 服务器无人值守」的方案（如本机单扩展多开窗口）：

| 维度 | 方案 1（已选定）：Wechatsync 无头 Node 运行时 + 混合开源拼装 | 方案 2：放弃 Wechatsync 适配器，全量 Playwright 自动化矩阵 | 方案 3：保留 Chrome 扩展内核 + Docker 多浏览器容器集群 |
| :--- | :--- | :--- | :--- |
| **核心思路** | 为 `@wechatsync/core` 实现 `NodeRuntime` 与多账号凭证池；公众号优先官方 API；Playwright 仅用于登录捕 Cookie 及后续补齐缺失平台；现有 Chrome 扩展桥接保持兼容兜底 | 用 Playwright 持久化 `storageState` 为每账号开无头 Chromium，模拟网页编辑器填表存草稿（类似 `MultiPub` / `AutoPublish`） | 改造 `ws-bridge.ts` 支持多扩展路由，服务器用 Docker 跑多个带扩展的 Chrome 容器分别登各组账号 |
| **防风控表现** | **最佳**：官方 API 零风控；Node HTTP API 不触发前端无头浏览器指纹；支持单账号独立代理 + 错峰抖动 + 熔断；高敏号保留真实浏览器兜底 | **最差**：无头浏览器运行完整前端反爬 JS，最易触发滑块/人机验证 | **中等**：真实浏览器环境较好，但机房多容器同 IP 仍易触发风控 |
| **资源开销（10+ 账号）** | **极低**：单 Node 进程几十 MB 内存，服务器轻松托管几十个矩阵号 | **高**：每个账号拉起 Chromium 吃内存与 CPU | **极高**：每组账号常驻完整 Chrome 容器（数 GB 内存起） |
| **复用与维护成本** | **低**：直接复用 Wechatsync 19 个现成适配器 + 复用成熟开源思路（`wechat-mp-cli` 官方 API 模式、Playwright `storageState` 登录） | **高**：放弃 19 个现成适配器，全部平台重写并维护 DOM 脚本 | **中**：适配器零改动，但多容器扩展状态维护与远程扫码繁琐 |

**用户最终选定：方案 1（含三层防风控与熔断机制），搭配「同机运行 + 默认封面图池轮换 + 同平台一文一号」。**

---

## 5. 系统架构与核心设计

### 5.1 总体分层与同机运行流

```mermaid
flowchart TD
    User["用户 (同机 Claude Code 对话)"] --> StudioSkill["写作与总控 Skill 层<br/>content-studio / style-extractor / styles/*"]
    StudioSkill --> WritePipe["解耦写作流水线<br/>风格 Skill × 本地素材 × 按需网络搜索"]
    WritePipe --> BatchDir["批次产物与账本<br/>batches/<batch-id>/manifest.json + *.md"]
    BatchDir --> ReviewGate{"审查模式?"}
    ReviewGate -->|默认: 人工审查| User
    ReviewGate -->|确认通过 / 免审| McpServer["升级版 Wechatsync MCP Server (本地 stdio)"]

    McpServer -->|快速入队/查状态/取消| BgWorker["独立后台分发进程 (Detached Runner)<br/>单账号文件锁 / 错峰抖动 / 日上限 / 熔断 / 幂等"]
    BgWorker --> Vault["多账号加密凭证池 (vault/) + 默认封面图池 (covers/)"]

    BgWorker --> Tier1["Tier 1 (v1): 微信公众号官方草稿箱 API<br/>AppID/AppSecret + 封面图池自动轮换"]
    BgWorker --> Tier2["Tier 2 (v1): Wechatsync NodeRuntime<br/>19个开源平台适配器 (隔离 Cookie/UA/Proxy)"]
    BgWorker --> Tier3["Tier 3 (兼容/预留): 现有 Chrome 扩展桥接<br/>+ v2 外部 Playwright 插件插槽"]

    LoginHelper["Playwright 登录助手 CLI<br/>一次登录/扫码 -> 导出 Cookie/UA 入凭证池"] -.-> Vault

    Scheduler["宿主机定时调度 (cron / launchd)"] --> Phase1["阶段 1: 检活 + 随机偏移 + claude -p 仅写作自检落盘后退出"]
    Phase1 --> BatchDir
    Phase1 -->|若 mode=auto_draft| BgWorker
```

---

### 5.2 工作区目录约定（我方建议，供核对）

为将用户资产与 Wechatsync 源码解耦（便于备份、迁移和同步上游代码），统一采用独立数据目录 `<CONTENT_STUDIO_HOME>`（通过环境变量指定，默认 `~/.content-studio`）：

```text
<CONTENT_STUDIO_HOME>/
├── styles/                          # 风格 Skill 仓库
│   ├── micro-scenario-promo-writing/ # 兼容接入用户现有写作 Skill
│   └── <extracted-style-name>/
│       ├── SKILL.md                 # 由 style-extractor 从范文自动提炼
│       ├── examples/                # 原始范文留存
│       └── style-profile.yaml       # 结构化风格指纹（字数、节奏、标题公式、禁忌项）
├── materials/                       # 本地素材库（按主题/客户/行业分文件夹）
├── covers/                          # 默认封面图池（供微信公众号等强封面平台轮换）
│   ├── default/                     # 全局默认封面图池
│   ├── by-style/<style-name>/       # 按风格匹配的封面图池（优先于 default）
│   └── by-account/<account-id>/     # 按账号定制的封面图池（最高优先级）
├── config/
│   ├── accounts.yaml                # 矩阵账号目录（不含明文密钥，仅引用 vault key）
│   ├── routing-presets.yaml         # 常用分发组合预设（如「公众号矩阵A组」「技术社区组」）
│   ├── risk-control.yaml            # 全局与分平台防风控参数（间隔、抖动、日上限）
│   └── schedules.yaml               # 定时写作+分发任务配置
├── vault/                           # 加密凭证目录（权限 0600，绝不入库）
│   └── <account-id>.enc.json        # 单账号隔离：Cookie/AppSecret/固定UA/Proxy
├── state/                           # 运行时状态（封面轮换游标、账号日计数、进程锁）
│   ├── locks/
│   ├── jobs/<job-id>.json           # 后台异步分发任务状态
│   └── daily-counters.json
├── batches/                         # 每次批量产文与分发的独立批次
│   └── 2026-11-26-batch-001/
│       ├── manifest.json            # 批次总账：文章列表、目标账号映射、推送状态、草稿URL
│       └── <article-slug>/
│           ├── article.md
│           └── assets/
└── logs/                            # 定时运行与巡检报告
```

---

### 5.3 模块一：解耦式写作与风格体系（Claude Code Skills）

将写作能力拆成两类内置 Skill + 无限可扩展的用户风格库：

1. **`style-extractor` Skill（范文提炼风格）**：
   - **输入**：用户提供的 1~N 篇范文（本地路径、粘贴文本或网页链接）+ 可选补充偏好。
   - **提炼维度**：读者画像与视角、开篇钩子模式、标题公式、段落节奏与字数区间、论证/闭环结构、语言风格与高频句式、严格禁用项。
   - **输出**：在 `styles/<style-name>/` 生成标准 `SKILL.md` + `style-profile.yaml` + `examples/`，并先展示提炼摘要与 1 段风格试写样例，用户微调认可后即生效。
2. **`content-studio` 总控 Skill（解耦批量创作 + 审查 + 分发交互）**：
   - **三积木解耦搭配**：
     - **风格**：列出 `styles/` 下所有风格（并兼容发现工作区 `.agents/skills/` 中已有的写作 Skill，如 `micro-scenario-promo-writing`）。
     - **素材**：指定 `materials/` 下某些文件/目录，或零素材纯选题。
     - **网络搜索**：显式开关（开启时调用 Claude Code 内置 WebSearch 或配置的搜索 MCP 获取实时信息，与本地素材融合写作；关闭时严格只用本地素材）。
   - **互动补全规则**：若用户未明确「风格、篇数、素材/是否联网、目标账号或预设、先审还是免审」，Agent 主动用简洁问题一次问齐，绝不静默瞎猜账号或风格。
   - **批次产物与同平台「一文一号」策略**：
     - 批量产文时自动扫描历史 `batches/` 避免重复选题；当目标包含同平台 N 个矩阵账号（例如 5 个微信公众号）时，默认按「一文一号」至少生成 N 篇差异化选题/视角的独立文章，并为每篇分配对应账号（跨不同平台如「公众号A + 知乎A + CSDN A」可共用同一篇文章）。
     - 按「一文一文件夹」落盘，并写入 `manifest.json`（含 `articleId`、正文哈希 `contentHash`、指定封面路径或留空、目标 `accountIds`、状态 `drafted`）。
   - **审查与免审双模式**：
     - **审查模式（默认）**：向用户展示批次汇总表（序号、标题、字数、风格、拟发账号、文件路径），支持自然语言定向修改（如「第 2 篇换个标题、第 4 篇删掉、第 3 篇改发到公众号B，其余发出去」），确认后调用 MCP 提交分发。
     - **免审 / 定时模式**：先由 Agent 按当前风格 Skill 的自检清单做一轮自动质量核验（不达标自动重写最多 1 次，仍不达标则标记 `needs_review` 跳过分发并上报），达标文章进入分发队列。

---

### 5.4 模块二：Wechatsync 无头多账号与防风控发布引擎

#### 1) `@wechatsync/core` 补齐 `NodeRuntime`（核心改造）
基于现有 [RuntimeInterface](../../../packages/core/src/runtime/interface.ts)，实现 Node.js 无头运行时：
- **`fetch`**：按单账号实例绑定：
  - 该账号专属 Cookie Jar（按域名匹配注入 `Cookie` 头，并将响应中的 `Set-Cookie` 写回该账号内存与加密凭证文件，实现会话自动续期且严格隔离）。
  - 该账号专属的固定 `User-Agent`、`Accept-Language` 与按 `headerRules` 规则动态附加的 `Origin`/`Referer`（替代 Chrome `declarativeNetRequest`）。
  - 该账号可选的独立 HTTP/HTTPS/SOCKS5 代理。
- **`cookies` / `getCookie` / `storage` / `session`**：全部严格按 `accountId` 隔离，零跨账号共享状态。
- **`dom`**：复用 `@wechatsync/core` 已安装的 `linkedom`。
- **正文图片转存**：复用现有 CLI 的本地图片解析与 base64/分片转存逻辑，确保文章正文配图自动上传至目标平台图床。

#### 2) 通道架构与 v1 / v2 边界（含我方阶段划分建议）
所有账号统一抽象为 `AccountDescriptor`（`accountId`, `alias`, `platform`, `channel`, `tags`, `dailyLimit`, `proxyRef`，以及可选的 `defaultAuthor`、`footerMarkdown`、`coverPool`）：

- **v1 必做通道**：
  - **Tier 1：`wechat-official-api`（微信公众号官方草稿箱通道）**：参考开源 `wechat-mp-cli` / `wechat-official-account-mcp` 模式，使用 `AppID + AppSecret` 换取并缓存 `access_token`，调用微信素材接口上传封面（`thumb_media_id`）与正文图片，调用 `draft/add` 写入草稿箱；将 Markdown 通过 `marked` + `juice` 转为干净的微信兼容内联样式 HTML。
  - **Tier 2：`node-cookie`（Wechatsync 19 个开源平台适配器）**：每个账号实例化独立的 `NodeRuntime(accountVault)` + 对应 `CodeAdapter`，调用 `checkAuth()` 与 `publish(article, { draftOnly: true })`。
  - **Tier 3（兼容既有能力）**：保持现有单连接 `ws-bridge.ts` 向后兼容，不改 Chrome 扩展源码，让已有扩展用户可把个别高敏账号路由到本机 Chrome。
- **v2 预留插槽（本期不实现）**：
  - 其余官方开放 API（WordPress/Typecho/博客园 MetaWeblog 迁入 core、语雀 Open API）。
  - 修改 `packages/extension` 实现多扩展 `profileId` 握手与一键导出 Cookie UI。
  - 外部 Playwright 适配器插件（如接入 `social-auto-upload` / `MultiPub` 补齐小红书、头条、抖音、简书）。

#### 3) 默认封面图池轮换机制（用户已选定：方案 A）
针对微信公众号官方 API 等强制要求封面的平台，解析封面的优先级为：
1. 文章自身显式指定的封面图（front matter `cover` 或文章文件夹内 `cover.{jpg,png,webp}`）；
2. 若无自身封面，按 `covers/by-account/<account-id>/` → `covers/by-style/<style-name>/` → `covers/default/` 顺序查找可用图片目录，使用持久化游标按顺序轮换选取一张图片（避免连续多篇撞同一张封面）；
3. 若连全局 `covers/default/` 均为空，在 `plan_batch_distribution` 干跑校验阶段即明确拦截并提示用户先放入默认封面图，绝不在推送中途才静默报错。

#### 4) 账号凭证池与登录助手（Account Vault & Login Helper）
- **加密存储**：每账号独立存放在 `vault/<account-id>.enc.json`（AES-256-GCM 加密，主密钥来自环境变量 `CONTENT_STUDIO_VAULT_KEY`）。
- **登录录入（`studio auth` CLI）**：
  - 官方 API 账号：交互录入 `AppID/AppSecret` 并立即校验 `access_token` 与草稿权限。
  - Cookie 账号：通过本机 **Playwright 登录助手**（`studio auth login <account-id>`）拉起可见浏览器登录页，用户人工扫码/登录后自动提取完整 Cookie 与固定 `User-Agent` 加密入库。
  - 若部署在无桌面的远程 Linux 服务器上：可在本地 Mac 运行 `studio auth export <account-id>` 导出加密单账号包后安全拷贝到服务器 `vault/` 导入（`studio auth import`）。
- **健康巡检四态**：`healthy` / `expiring_soon` / `expired` / `paused_risk_control`。

#### 5) 异步后台分发、同平台一文一号校验与防风控熔断
- **长任务异步执行（我方工程决策，解决超长错峰超时问题）**：
  - 10+ 账号串行错峰（每篇间隔 30~180 秒）可能持续 1~2 小时，不能在同步 MCP 调用中阻塞等待。
  - `execute_batch_sync` 负责校验并启动一个**独立的后台分发进程（detached worker）**，立刻返回 `jobId` 与预计完成时间；用户随时可在 Claude Code 里通过 `get_batch_status` 查进度或用 `cancel_batch` 中止，任务结束后写入 `logs/` 并按需推送 Webhook 通知。
  - 通过 `state/locks/` 下的账号级文件锁，确保多个批次或定时任务不会同时并发操作同一个账号或破坏同平台错峰节拍。
- **同平台「一文一号」强制校验（用户已选定：方案 A）**：
  - 在 `plan_batch_distribution` 与实际分发前，校验同一篇 `articleId` 对应的目标账号列表里，**同一个 `platform` 最多只能出现 1 个账号**；若检测到同平台多号重复分配，默认拒绝并提示用户拆成多篇不同文章（除非用户显式传 `allowDuplicateOnSamePlatform: true` 覆盖）。
- **错峰节流与熔断**：
  - 同平台多账号严格串行 + 30~180 秒随机抖动（跨不同平台可有限并行），单账号执行每日推送上限（默认 5 篇/天，可在 `risk-control.yaml` / `accounts.yaml` 调整）。
  - 统一识别 401/403/429、登录跳转及响应体风控/验证码关键词：触发后**立刻将该账号置为 `paused_risk_control`**，终止该账号本次及后续分发（绝不高频重试、绝不自动绕过验证码），记录告警与人工恢复命令（`studio auth resume <account-id>`），**绝不阻塞批次内其他正常账号**。
- **幂等防重账本（`manifest.json`）**：
  - 记录每个 `(articleId, accountId)` 的状态：`pending | synced | failed | skipped_risk_control`，以及 `contentHash`、`postId`、`draftUrl`、`syncedAt`。
  - 重试批次时默认跳过已 `synced` 且 `contentHash` 未变的条目，杜绝重复写入草稿箱。

---

### 5.5 模块三：升级版 MCP Server 接口（本地 `stdio`）

在现有 [packages/mcp-server](../../../packages/mcp-server/src/index.ts) 基础上升级（保持向后兼容单篇 `sync_article` 工具），直接读写本机 `<CONTENT_STUDIO_HOME>`：

| MCP Tool | 职责 |
| :--- | :--- |
| `list_accounts` | 列出所有已配置账号（平台、别名、标签、通道类型、健康状态、今日已发/日上限） |
| `check_accounts_health` | 检测指定账号或全部账号的登录态与可用性，标出过期/熔断账号 |
| `list_styles_and_materials` | 列出 `styles/` 下所有风格 Skill、`materials/` 下素材与 `covers/` 封面池概况 |
| `plan_batch_distribution` | 干跑校验批次 `manifest.json` 与文章→账号路由（校验同平台一文一号规则、封面池是否就绪、账号健康、日上限、重复项、预计错峰耗时），返回确认计划 |
| `execute_batch_sync` | 启动后台异步分发任务（支持只重试失败项），立即返回 `jobId` 与跟踪信息 |
| `get_batch_status` | 查询指定 `jobId` 或批次的实时分发进度、已生成的草稿链接、失败/熔断告警 |
| `cancel_batch` | 优雅中止正在排队/错峰等待中的后台分发任务（已完成的条目保留在 `manifest.json`） |
| `manage_schedules` | 查看、创建、暂停、启用或手动试跑 `schedules.yaml` 中的定时任务，并同步宿主机定时条目 |

---

### 5.6 模块四：两阶段持续定时自动化

- **声明式任务配置（`config/schedules.yaml`）**：每条任务包含：
  - `id`、`enabled`、`cron` 表达式 + `jitterMinutes`（随机延迟偏移，如 0~25 分钟，避免整点机械齐发）
  - 写作组合：`style`、`count`（每次产文数）、`materials`、`enableWebSearch`、`topicPrompt`
  - 执行模式：`mode: auto_draft`（写完自检并自动触发后台推草稿箱）或 `mode: generate_only`（只写完落盘，等人上线在 Claude Code 审完再发）
  - 分发路由：`routing`（按预设或账号组按「一文一号」自动配对）
  - 通知方式：本地巡检日志 + 可选 Webhook（飞书/企微/钉钉/Telegram 推送草稿链接汇总与过期/熔断告警）
- **两阶段解耦执行（我方工程决策）**：
  - 由宿主机调度器（Linux `cron` / `systemd timer`，macOS `launchd`）通过 `studio schedule sync` 统一托管。
  - **阶段 1（生成阶段）**：轻量前置脚本先执行随机时间偏移 + 目标账号健康预检（若目标账号全部不可用/已熔断则直接告警退出，不白花写作 Token）→ 启动 `claude -p`（Claude Code 无头模式）按 `content-studio` Skill 完成写作、自检与落盘 `batches/<id>/manifest.json`，**完成后立即退出 `claude -p` 进程**（不长时间挂着大模型会话）。
  - **阶段 2（分发阶段）**：若任务为 `auto_draft` 且存在通过自检的文章，由确定性的 Node 后台分发器接手，按防风控错峰节奏逐篇推送草稿箱，全部结束后写巡检报告并发送通知。

---

## 6. 我方做出的默认决策清单（请评审时重点核对）

以下工程与默认行为决策在设计中由我方先行拍板，你阅读时如有异议可直接推翻：

1. **长任务改为后台异步执行**：`execute_batch_sync` 改为异步入队并立即返回 `jobId`，新增 `get_batch_status` / `cancel_batch` 工具，避免 10+ 账号错峰耗时 1~2 小时导致 MCP 超时卡死。
2. **定时任务拆成两阶段**：`claude -p` 只负责写作自检并落盘 `manifest.json` 后马上退出，耗时的错峰推草稿由独立 Node 分发器接管，省资源且稳定。
3. **v1 通道范围收口**：v1 聚焦「微信公众号官方草稿箱 API（Tier 1）+ Wechatsync `NodeRuntime` 19 个开源平台（Tier 2）+ Playwright 登录助手 CLI」，保持现有单扩展桥接不变；不改动 Chrome 扩展源码，非微信官方 API（WordPress/MetaWeblog/语雀 Open API）及小红书/头条/抖音 Playwright 插件留待 v2。
4. **账号可选元数据预留**：在 `accounts.yaml` 里为每个账号提供可选的 `defaultAuthor`（默认署名）和 `footerMarkdown`（固定文末引流签名），不填则不附加，后续需要区分矩阵号人设时随时可用。
5. **保守防风控默认参数**：同平台默认串行 + 30~180 秒随机抖动 + 每账号默认日上限 5 篇（均可在 `risk-control.yaml` 调整）。
6. **工作区与 Wechatsync 源码分离**：用户风格、素材、封面池、凭证与批次账本存放在独立 `<CONTENT_STUDIO_HOME>`，便于备份、服务器迁移与升级上游源码。

---

## 7. 留给实现者（Builder）决定的细节

以下工程实现细节交由后续规划与实现阶段自主敲定：
- monorepo 内部包划分方式（例如新增 `packages/studio-engine` 还是放在 `packages/core` / `packages/mcp-server` 内）。
- `undici` / `tough-cookie` / `playwright` 等具体 npm 依赖选型与版本。
- `vault/` 加密文件的具体密钥派生算法（如 scrypt/PBKDF2）与进程文件锁实现。
- `manifest.json`、`accounts.yaml`、`schedules.yaml`、`risk-control.yaml` 的具体 Zod Schema 字段命名与 CLI 子命令细节。
- 微信公众号 Markdown → 微信兼容内联 HTML 排版主题的默认 CSS 细节。
- 测试策略（单元测试 Mock 平台响应、风控熔断/一文一号/封面轮换/幂等账本测试、以及真实账号冒烟验证方案）。
