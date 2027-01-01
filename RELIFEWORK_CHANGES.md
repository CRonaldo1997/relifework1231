# 寿再办公 (RE LIFE WORK) 改造说明

本文档记录从上游最新 DeepSeek Harness 基线提交 `a22ed7ca`（`baseline upstream 1231`，`0.4.1-alpha.1`）到当前内网版 **寿再办公（RE LIFE WORK）** 的全部修改点，供后续维护和升级上游版本的编程 Agent 参考。

## 一、保留的上游新特性

本次改造采取最小侵入式覆盖策略，保留了上游新版的核心能力：

- 默认 Agent 预设 `ptc`（编程工具调用）及 `tool-cua`、`progress-updates`、`tool-cordis`
- 辅助模型配置能力（`auxiliary-model` 及 `ModelsSection` 中的 `AuxiliaryModels`）
- 会话全文搜索 `session-search-sqlite` 与 `session-environment`
- 新版 `@deepseek-ai/dsh-llm/types` 声明合并、`client/ui-action-cards`、`client/ui-code-viewer`、`client/input-trigger` 等

## 二、品牌化与 UI 定制（去 DeepSeek 化）

### 1. Logo、图标与桌面安装包资源

- 替换侧栏明暗主题横版 SVG Logo、狮子吉祥物及品牌组件：
  - `packages/client/ui-brand-official/src/client/Brand.tsx`：导出 `OfficialBrandMark`（狮子图标，用于折叠窄栏及首页中心）与 `OfficialBrandName`（明暗自适应 `logo-plan-a-light.svg` / `logo-plan-a-dark.svg`）。
  - `packages/client/ui-brand-official/src/client/Brand.module.css`：控制明暗主题切换与自适应宽度。
  - `packages/client/ui-brand-official/src/client/index.ts`：移除空白首页像素鲸鱼背景，取消 `DSH_CLIENT_BUILD_PROFILE === 'official'` 门控，使所有构建模式均展示寿再办公标识并填充 `conversation.hero.brand.mark`。
  - `packages/client/ui-brand-official/src/client/assets/`：`logo-plan-a-light.svg`、`logo-plan-a-dark.svg`、`relifework-lion.png`、`china-re-life-logo.png`、`china-re-life-mark.png`。
  - `svgs/logo_plan_A.svg`、`svgs/logo_plan_A_dark.svg`。
- 修复展开态侧栏头部 Logo 裁切并去掉左侧狮子头：
  - `packages/client/ui-sidebar/src/client/SidebarRoot.tsx`：展开态（`wide`）移除 `sidebar.brand.mark` 渲染，仅展示横版 Logo；折叠态窄栏仍保留狮子头作为展开按钮。
  - `packages/client/ui-sidebar/src/client/SidebarRoot.module.css`：`.logoRow` 改为 `height: auto; min-height: 64px; overflow: visible`，`.brandIdentity` / `.brandName` 改为 `width: 100%; height: 100%`，避免固定 `24px` 高度截断下方的 `RE LIFE WORK` 字样。
- 替换 Web 与桌面端图标及清单：
  - `apps/web/index.html`、`apps/web/public/manifest.webmanifest`（标题与名称为 `寿险智慧办公`）。
  - `apps/web/public/apple-touch-icon.png`、`favicon.svg`、`favicon-dark.svg`、`icon-192.png`、`icon-512.png`、`icon-maskable-512.png`。
  - `apps/desktop/resources/icon.png`、`icon.svg`、`icon-windows.png`、`icon-windows.svg`、`tray-windows.ico`。
  - `apps/desktop/installer/assets/brand.png`、`brand-2x.png`、`brand-dark.png`、`brand-dark-2x.png`、`uninstaller-sidebar.png`。

### 2. 开机欢迎动画与音频

- 新增媒体文件：`apps/web/public/opening.webm`、`apps/web/public/opening-audio.m4a`。
- 修改启动页：
  - `packages/client/web/src/boot-page.ts`、`packages/client/web/src/boot-page.module.css`、`packages/client/web/src/boot.ts`：播放开机视频与音频，展示「欢迎使用寿再办公 / Welcome to RE LIFE WORK」，并遵循 `prefers-reduced-motion`；在 `mountClient` 前等待 `page.waitForAnimation()`（上限 `7500ms`）。
  - 同步更新测试：`packages/client/web/tests/boot-page.client.spec.ts`、`packages/client/web/tests/boot.client.spec.ts`。
- 桌面端媒体支持：
  - `apps/desktop/src/web-document.ts`：增加 `.webm` / `.m4a` / `.mp4` MIME 类型并支持 HTTP `Range`（`206 Partial Content` / `416`）。
  - `apps/desktop/src/main.ts`：放行 `/opening.webm` 与 `/opening-audio.m4a` 静态资源，添加 `autoplay-policy=no-user-gesture-required` 启动参数。

### 3. 去掉「预览版说明」弹窗

- `packages/client/ui-settings-models/src/client/index.ts`：移除 `settings.onboarding` 中的 `welcome-notice`（预览版说明）注册及对应状态与未用导入，启动时不再弹出预览版说明。

### 4. 文案、桌面元数据与预设角色提示词

- 批量替换客户端、桌面端、连接器及实验包中文词典中的 `DeepSeek Harness` / `DSH` / `深度求索中` / `探索未至之境` 为 `寿再办公`（以及桌面端应用菜单关于/隐藏/退出项的 `RE LIFE WORK`）。
- `apps/desktop/package.json`：描述改为 `寿再办公 (RE LIFE WORK) 桌面客户端`，作者改为 `中国人寿再保险有限责任公司`。
- `apps/desktop/scripts/electron-builder-config.mjs`：`productName: 'RelifeWork'`、协议名 `RelifeWork`、安装包命名 `relifework-${version}-${os}-${arch}`、版权保留 DeepSeek Harness MIT 声明并随包携带 `LICENSE-DeepSeek-Harness.txt`，NSIS 快捷方式与卸载名设为 `寿再办公` 并使用 `tray-windows.ico`。
- `apps/desktop/scripts/desktop-build-paths.mjs`、`apps/desktop/scripts/uninstall-registration.ps1`：同步可执行文件名 `RelifeWork.exe` / `relifework`。
- `apps/desktop/installer/locales/zh_CN.json`、`apps/desktop/src/locale.ts`、`apps/desktop/src/main.ts`（`aboutPanelOptions.applicationName = 'RE LIFE WORK'`）。
- 替换全部 Agent 预设的 `persona.prefix` 为中再寿险内网助手身份提示词：
  - `packages/bundle/web-app/presets/ptc.patch.yml`、`standard.patch.yml`、`chat.patch.yml`、`minimal.patch.yml`
  - `packages/bundle/sdk-preset/presets/ptc.patch.yml`、`standard.patch.yml`

## 三、本地记忆、用户确认式自我进化与技能管理

### 1. 工作区接线

- `tsconfig.base.json`：新增 `@deepseek-ai/dsh-memory-local`、`@deepseek-ai/dsh-self-evolution`、`@deepseek-ai/dsh-client-ui-settings-memory` 路径映射。
- `tsconfig.host.json`：新增 `packages/context/memory-local`、`packages/context/self-evolution`。
- `tsconfig.client.json`：新增 `packages/client/ui-settings-memory`。
- `packages/bundle/web-app/package.json` 与 `packages/bundle/web-app/cordis.patch.yml`：
  - 挂载 `memory-local`（数据目录 `dshHomePath('memories')`）、`self-evolution`（`skillsDir: dshHomePath('skills')`、`stateDir: dshHomePath('skills-evolution')`）、`ui-settings-memory` 与 `tool-session-query`。
  - 将 `session-query-sqlite` 的 `openAt` 从 `never` 调整为 `first-search`。

### 2. 本地双层记忆（`packages/context/memory-local`）

- 管理全局 `USER.md` 与按工作区隔离的 `MEMORY.md`，支持快照冻结注入与异步轮次提取，并提供 owner 鉴权的 `GET/POST /api/memory` 接口。
- `src/http.ts`：`listNamedWorkspaces()` 可选读取 `ctx.get('workspaceRegistry')`（`devDependencies` 与 `tsconfig.json` 引入 `@deepseek-ai/dsh-workspace`，不加硬 `peerDependencies`），聚合侧栏全部已注册工作区及其显示名 `title`，按 `workspaceMemoryKey(cwd)` 关联各自的 `MEMORY.md` 条目数（暂无记忆的工作区显示 `(0)`，也可直接切换新增）；历史磁盘目录兜底取末级目录名。
- `packages/client/ui-settings-memory/src/client/MemorySection.tsx`：项目级记忆下拉菜单仅展示工作区名称与条目数（不展示完整路径），切换时清空旧状态并加载对应工作区记忆。
- 适配新版类型系统：将 `MessageSourceMap` 声明合并统一放入 `declare module '@deepseek-ai/dsh-llm/types'`（`src/extractor.ts`）。

### 3. 用户确认式自我进化（`packages/context/self-evolution` + `packages/client/ui-settings-memory`）

**核心设计原则：严禁静默写入 `~/.dsh/skills/`。**

- `packages/context/self-evolution/src/skill-store.ts`：
  - 在 `stateDir/proposals.json` 维护待确认/已应用/已忽略提案，避免写入元数据触发技能目录热重载。
  - 新增 `validateActions()` 无副作用预校验（过滤非法名称、重复创建、`pinned` 锁定技能、不唯一/不存在的补丁片段以及越界路径）。
  - 新增 `createProposal()`、`listProposals()`、`resolveProposal(id, 'approve' | 'dismiss')`；批准时二次校验当前磁盘状态，冲突时返回错误且不覆盖外部改动。
  - 保留零 LLM 闲置技能维护器 `runCurator()`（仅针对 `createdBy === 'agent'` 且非 `pinned` 技能做 `active -> stale -> archived` 归档，不删除文件）。
- `packages/context/self-evolution/src/reviewer.ts`：
  - 同样将 `MessageSourceMap` 合并至 `@deepseek-ai/dsh-llm/types`。
  - 评审时注入本轮调用过以及主题相关的本地技能原文片段，区分 `create`（无同类技能）与 `optimize`（优化已有技能 / 补充配套文件）。
  - 要求模型输出中文 `summary` 与严格校验的 `actions`，仅调用 `proposeSkillEvolution()` 写入暂存区；`reviewAndEvolveSkills()` 保留为兼容包装，不再直接写技能目录。
- `packages/context/self-evolution/src/http.ts`：
  - 注册 owner 鉴权接口 `GET/POST /api/self-evolution/proposals`，支持查询 `reviewing` 状态、提案列表以及执行 `approve` / `dismiss`。
- `packages/context/self-evolution/src/index.ts`：
  - 监听 `agent/turn-stopping` 后异步生成草案并跟踪 `pendingReviewCounts`，暴露 `.volatile()` 开关 `enabled`。
- `packages/client/ui-settings-memory/src/client/`：
  - `MemorySection.tsx` / `MemoryIcon.tsx`：左侧栏「记忆」编辑面板。
  - `SelfEvolutionRow.tsx`：「设置 → 通用 → 自我进化」实时开关。
  - `proposal-store.ts`、`SelfEvolutionCard.tsx`、`SelfEvolutionCard.module.css`：在 `conversation.chat.turnTail` 挂载轻量确认卡片。
    - 新建技能提示「未发现同类技能，是否创建新技能『xxx』？」
    - 优化技能提示「检测到可改进经验，是否优化现有技能『xxx』？」
    - 支持展开预览完整 `SKILL.md` / `- / +` Diff / 配套文件，并提供「确认创建 / 确认优化」与「暂不进化」按钮。
- 单元测试：`packages/context/self-evolution/tests/skill-store.spec.ts`（6 项）与 `reviewer.spec.ts`（3 项）覆盖预校验、创建/优化确认、忽略、冲突检测与归档流程。

### 4. 技能管理面板与 HTTP 接口

- `packages/api/session-controller/src/skills-manager.ts`（在 `src/skill-catalog.ts` 注册，`package.json` / `tsconfig.host.json` 补充 `dsh-home-paths` 依赖）：提供 `/api/skills-manager/*`（列表、详情、文件预览、`.zip` 上传、文件夹上传、启停切换、删除）。
- `packages/client/ui-skill/src/client/SkillsManagerPanel.tsx`、`SkillsManagerPanel.module.css`、`SkillsPanelIcon.tsx`（在 `src/client/index.ts`、`locales.ts`、`package.json`、`tsconfig.json` 注册）：左侧栏「技能」管理面板。

## 四、Web Search / Web Fetch 自定义服务配置

- `packages/web/web-fetch-http/src/custom-providers.ts`：实现用户自定义的 Tavily 与 Firecrawl (v2) 搜索/抓取提供方（支持内网端点及通过 `ctx.credentials` 按引用解析密钥）。
- `packages/web/web-fetch-http/src/index.ts`：在 `Config` 中新增 `.volatile()` 字段 `customProviders` 并监听 `loader/volatile-update` 动态重注册。
  - 注意：因 `exactOptionalPropertyTypes: true` 与 `.volatile()` 组合的类型限制，`export const Config = z.object(...)` 不再显式标注 `: z<Config>`。
- `packages/client/ui-settings-web-search/src/client/CustomWebProvidersSection.tsx` / `.module.css`：在联网搜索设置页提供增删改与 API Key 配置界面。
- `packages/client/ui-settings-web-search/src/client/index.ts`、`web-search-card-controller.ts`、`WebSearchCard.tsx`：接入 `web-fetch-http` 设置域并同步更新 `tests/controller.client.spec.ts`。

## 五、去外网模型、禁自动更新、禁主动外发数据

### 1. 禁用外网模型与账号体系

- `packages/bundle/base/cordis.patch.yml`：
  - 禁用 `llm-deepseek`、`llm-deepseek-account`、`deepseek-account`、`deepseek-auth`、`web-search-deepseek`、`web-deepseek-api`。
  - 默认模型改为 `provider: intranet-openai`、`model: qwen3.8-flash-next`。
- `packages/bundle/web-app/cordis.patch.yml` 末尾 `closed-network policy` 区块：再次显式禁用上述服务及 `deepseek-account-notifications`、`ui-account-notifications`、`ui-settings-account`、`deepseek-chat-import`。
- `packages/client/ui-settings-models/src/client/ModelsSection.tsx`：将 `catalogOffered` / `catalogEnabled` 设为 `false`，隐藏内置公网模型目录页签，仅保留自定义 OpenAI 兼容端点配置。
- `packages/bundle/web-app/presets/ptc.patch.yml`、`packages/bundle/sdk-preset/presets/ptc.patch.yml`：禁用 `tool-plugin-market`。
- `apps/desktop/src/welcome-api.ts`：`needsWelcome()` 恒返回 `false`，桌面端免登录直进工作区。
- `apps/desktop/src/welcome-backend.ts`：对 `account.state()` 与 `productAnalytics.*` 增加异常兜底，兼容对应插件被禁用的场景。

### 2. 禁止自动更新

- `apps/desktop/src/update-coordinator.ts`：默认关闭更新检查，仅当显式设置 `DSH_DESKTOP_ENABLE_AUTO_UPDATE === '1'` 时启用。
- `apps/desktop/src/main.ts`：仅在 `DSH_DESKTOP_ENABLE_AUTO_UPDATE === '1'` 时向应用菜单加入「检查更新…」。
- `packages/client/ui-settings-general/src/client/DesktopUpdateIndicator.tsx`：返回 `null`，隐藏更新状态提示与徽标。
- `packages/client/ui-settings-general/src/client/index.ts`：移除 `DesktopChannelSource` / `DesktopChannelRow` / `DesktopChannelToast`（禁用在线更新通道切换与弹窗）。

### 3. 禁止主动外发数据

- `apps/desktop-host/cordis.patch.yml`：禁用 `remote-config`（防止请求 `https://harness.deepseek.com/api/v0/config`）。
- `packages/bundle/base/cordis.patch.yml`：禁用 `session-log-deepseek`，禁用 `session-telemetry-otel` 并设 `mode: DISABLED`。
- `packages/bundle/web-app/cordis.patch.yml`：禁用 `desktop-product-telemetry`、`product-analytics`（`enabled: false`）、`session-log-deepseek`、`ui-message-feedback`、`ui-settings-session-log`。

## 六、后续升级与开发注意事项

### 1. 已知踩坑点（必读）

1. **增量编译时间戳（mtime）坑**：从旧仓库或外部目录复制文件覆盖源码时，若保留旧的修改时间（mtime），增量编译器 `tsrs` 会因 `lib/types/*` 时间较新而跳过重编，导致打包产物仍是上游旧代码（此前出现过 `ui-brand-official` 退回鲸鱼图标与「本地构建」）。**升级或批量复制后务必刷新 mtime 并清理受影响包的 `lib/` 再执行 `pnpm run build`**；打包前可用脚本确认 `packages/client/ui-brand-official/lib/client.js` 中包含 `sidebar.brand.name` / `conversation.hero.brand.mark` 且不含 `pixel-whale`。
2. **工作区版本号对齐**：`memory-local`、`self-evolution`、`ui-settings-memory` 的 `package.json` `version` 必须与仓库根版本完全一致（当前为 `0.4.1-alpha.1`），否则桌面打包预检 `DshFamily.verifyVersions` 会报错退出。
3. **Windows 下前端热监听**：上游默认编译器 `tsrs` 在 Windows 暂不支持 `--watch`，运行 `pnpm run dev:web` 前需设置 `$env:DSH_TYPESCRIPT_COMPILER='typescript6'`。
4. **声明合并位置**：新增 `MessageSourceMap` 或 `LlmRequestPurposeMap` 成员时必须合并到 `@deepseek-ai/dsh-llm/types`（而非 `@deepseek-ai/dsh-llm`）。
5. **打包时避免占用构建产物**：运行 `pnpm run build` 或 `package:desktop:win:x64:unsigned` 前需先停止本仓库启动的 `dsh web` / `start:desktop` / `dsh-cua-windows.exe` 进程，否则 CUA helper 目录校验会报文件损坏或占用。

### 2. 基线对照与提交结构

- `a22ed7ca`：`baseline upstream 1231`（纯净上游基线，随时可用 `git diff a22ed7ca` 审阅全部定制改动）。
- `5eef7d6e`：`feat: customize upstream DeepSeek Harness into RelifeWork (寿再办公)`。
- `9d2bfe78` / `b8c52217`：项目级记忆按侧栏工作区名称下拉切换及 `pnpm-lock.yaml` 同步。

### 3. 升级上游 DeepSeek Harness 的标准流程（SOP）

1. 将新版上游源码提交至独立的 `upstream` 分支，保留纯净上游基线。
2. 基于 `main` 切出升级分支并 `git rebase upstream`（或 `git merge upstream`）：
   - `locales.ts` / `zh.json` 冲突一律接受上游版本，随后重跑品牌替换。
   - `pnpm-lock.yaml` 冲突直接接受上游版本，随后执行 `pnpm install`。
   - `cordis.patch.yml` 保留上游新增插件/特性行，叠加本文件中的禁用与挂载项。
   - 同步 3 个自定义包的 `package.json` `version` 到新上游版本。
3. **关键安全审查**：用 `git diff <旧upstream>..<新upstream>` 扫描上游新增的插件、外网域名、遥测上报、账号入口、更新检查与新预设提示词，补充到闭网禁用清单和角色提示词覆盖中。
4. 清理受影响包的 `lib/` 后执行全量构建与测试验证：
   - 安装依赖：`pnpm install`
   - 全量类型检查：`pnpm run typecheck`
   - 定制包单测：`npx vitest run packages/context/memory-local/tests packages/context/self-evolution/tests packages/web/web-fetch-http/tests/fetch-http.spec.ts packages/client/web/tests/boot-page.client.spec.ts packages/client/web/tests/boot.client.spec.ts packages/client/ui-settings-web-search/tests/controller.client.spec.ts apps/desktop/tests/web-document.spec.ts`
   - 全量构建：`pnpm run build`
   - Windows 无签名安装包打包（含运行时冒烟测试）：`pnpm run package:desktop:win:x64:unsigned`（产出位于 `apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/relifework-<version>-win-x64-unsigned.exe`）
5. 人工快速核验：开机动画与音频、无预览版说明弹窗、无登录框、左上角横版 Logo、首页小狮子、记忆按工作区名称切换、技能管理面板、自我进化确认卡片（含预览与确认/忽略）、自定义联网搜索设置。
