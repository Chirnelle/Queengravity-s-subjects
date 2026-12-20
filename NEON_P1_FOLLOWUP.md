# WorkBuddy P1 审阅核查回复与待确认问题

> 回应：`1.md`（Neon 对 `NEON_CONSULT_P1.md` 的审阅）
> 契约原文（Neon 本次未收到）：`C:\Users\Chirnelle\.gemini\antigravity\brain\c59e8fa7-689b-41d6-ad32-92b71057ed55\contract_workbuddy_p1_v1.md`
> 本轮范围：只读核查 + 可安全落地的源码/白名单/构建与单测修复。**未部署、未重启 Antigravity/Hub、未触碰 live `hub-state.json` / profiles / live `app.asar`、未 git commit/restore。** 实机冒烟与部署门禁待用户批准后执行。

---

## 0. 相对 Neon 审阅前提的事实更正与本轮已完成项

### 0.1 事实更正

1. **`scripts/deploy.mjs` 原先没有未提交脏改动**：本轮修复前 `git diff -- scripts/deploy.mjs` 为空；`src/hub/workbuddyProfiles.ts` 是**已跟踪文件**的 P1 修改（不是未跟踪文件）。
2. **契约 §0 有真实 CLI 证据**：Neon 没拿到 `contract_workbuddy_p1_v1.md`。其中 §0 是对真实 `@tencent-ai/codebuddy-code@2.191.1` 的只读/隔离探针记录：
   - `initialize` + `session/new` 真实返回 `sessionId` / `models`（INTL 26 个、CN 18 个），且确认 `session/new` 会在 `.codebuddy/projects/<encoded-cwd>/<sessionId>.jsonl` 创建 2 行约 376B 的 JSONL，因此探测必须清理；
   - 只读扫描 2,812 条 CN + 1,014 条 INTL 真实 usage 行（共 3,826 行）：`rawUsage.quota.percent` 是**已消耗百分比**（当日单调 0 → 89/99），`reset_at` 是 **Unix 秒字符串**（例 `"1797437013"`），`remainingPercent = clamp(100 - percent, 0, 100)`；
   - 真实 JSONL 顶层有 `timestamp`，但契约 §1 的 `WorkbuddyJsonlUsageRecord` 未包含时间戳字段（与下文 `reconciledAt` 问题相关）。

### 0.2 本轮已落地的修改（均遵守未部署前提）

1. **补齐部署白名单（Neon 指出的高危缺口）**
   - `scripts/deploy.mjs` `REQUIRED_BUILD_FILES`（原 74 项 → 76 项）新增：
     - `'hub/workbuddyAuthService.js'`
     - `'hub/quota/workbuddyJsonlLedger.js'`
   - 路径与 `npx tsc` 产物一致；`deploy.mjs` 其余代码未动。
2. **阻断 hub 初始化失败时的静默 legacy 登录回退（回应 Neon 对 `customIpc.ts` 的核查项）**
   - `src/customIpc.ts` 的 `hub:open-provider-login` 在 `getHub()` 为空时直接返回 `hubUnavailable`，不再落入 legacy `launchWorkbuddySilentLogin`。
   - 仍保留“legacy/stub hub 缺少 `workbuddyAuth`”时的旧回退路径，满足契约 §5 的旧测试兼容要求。
3. **更新白名单数量断言测试**
   - `src/__tests__/context-compactor.test.ts`、`src/__tests__/hud-visual-state.test.ts`：`74 → 76`，并新增断言 `hub/workbuddyAuthService.js`、`hub/quota/workbuddyJsonlLedger.js` 均在 `REQUIRED_BUILD_FILES` 中。

### 0.3 本轮验证证据

| 检查 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | exit 0 |
| `npm run build` | exit 0；`dist` 为仓库跟踪目录，已重新生成构建产物（未提交） |
| 新模块产物 | `dist/hub/workbuddyAuthService.js` 52,539 B；`dist/hub/quota/workbuddyJsonlLedger.js` 11,111 B |
| 白名单完整性 | `REQUIRED_BUILD_FILES` 76/76 全部存在于 `dist` 且非空 |
| 定向测试（deployment + P1 5 个测试文件） | 6 files / 73 passed / 3 skipped |
| 全量 `npx vitest run` | **122 files / 2608 passed / 3 skipped / 0 failed** |
| `git diff --check` | exit 0（仅 CRLF 提示） |
| 敏感信息扫描（8 个变更源码文件） | 0 命中 |
| `node scripts/deploy.mjs --check` | exit 1：`UNSUPPORTED_RUNTIME: dist/main.js: already patched; use the verified original archive for this version.`（原因见 §2，不是白名单问题） |
| 部署 / 重启 / 实机冒烟 | **未执行**（需用户批准，且当前 live `app.asar` 与 deploy 状态不一致，见 §2） |

---

## 1. Neon 核查项逐条对账（基于实际代码）

### 1.1 打包白名单 — 已修复

- `scripts/deploy.mjs` 的 `preflight()` 会逐项检查 `REQUIRED_BUILD_FILES` 在 `dist/` 存在且非空；`deploy()` 会把它们复制到 `app.asar` 的 `dist/modelPatch/<file>` 并在打包后逐一核对 SHA/字节；`scripts/hash_check.mjs` 也会遍历同一清单对比已安装 `app.asar` 中的 `dist/modelPatch/` 与本地 `dist/`。
- 修复后已由 `deployment.test.ts` 的 `includes every relative runtime dependency in the deployed addon` 用例验证（该用例会检查清单中每个文件及其相对 `require` 依赖；`npm run build` 前因缺新模块失败，构建后通过）。

### 1.2 模型目录持久化闭环 — 确认未闭环，留给 `REQ-003`

- `src/hub/workbuddyAuthService.ts`：`probeWorkbuddyAcp()` 解析 `session/new` 的 `result.models`（`availableModels`），但 `authProbe()` 只更新 `auth` 状态并返回 `result.models`；**没有调用 `workbuddyModels` 管理器持久化或合并模型目录**。
- `src/hub/httpRoutes.ts`：`POST /_hub/workbuddy/:source/verify` 返回 `{ ok, ...meta, result, auth, quad }`（`result.models` 嵌套在 `result` 内）。这是**严格按契约 §5 的响应形状**（契约未要求顶层 `models`）。
- `src/customIpc.ts`：`buildSuccess()` 中的 `models` 是 `modelsManager.getSnapshot()`（既有本地/预设/本地缓存目录），不是本次 ACP probe 的实时 `availableModels`；`models-refresh` 也仍走 `workbuddyModels.refresh()` 的本地只读缓存探测。
- **结论**：Neon 的 WARN 点成立。P1 只完成 ACP 探活与模型返回；把 `availableModels` 落盘/与 `product*.json` 合并、刷新 HUD 下拉是 `REQ-003`（Wave 1A）的范围，当前不能视为已完成。

### 1.3 本地 HTTP 路由防滥用 — 已确认安全

- `src/hub/httpRoutes.ts` 的统一入口在路由分发前校验：
  - 仅 `GET /_hub/ui` 允许无 Bearer（要求 same-origin loopback，且页面内嵌 token）；
  - 其余 `/_hub/*` 全部要求 `Authorization: Bearer <token>`，用 `timingSafeEqual` 比较（不匹配直接 401）；
  - 带 `Origin` 头的请求除 `/_hub/ui` 与 `/_hub/workbuddy/free-quota*` 的 same-origin loopback 外一律 403 `origin_not_allowed`；
  - 上游 loopback guard 还会先限制 loopback Host/Origin（脚本注释与既有代理安全层）。
- 新增 `POST /_hub/workbuddy/(:source/)?(login|logout|verify)` 走同一入口：跨站浏览器请求（带 Origin）403，无 token 401；HUD 实际走 IPC，不受该 Origin 限制影响。

### 1.4 Staging 同账号强制重登 — 代码路径确认，风险真实存在，需实机冒烟 + Neon 定策

- `authLogin()`（`workbuddyAuthService.ts`）：
  - `!forceReauth` 且本地 `.info` 合法 → 先 `authProbe`；成功返回 `already_connected`（不打开登录）；`account_restricted` 直接失败；`auth_expired` 才进入 staging；
  - `forceReauth` 跳过已有凭据探活，直接创建 `profiles/.login-staging/<wb-cn|wb-intl>-<uuid>`，调用 `launchWorkbuddySilentLogin(..., { forceReauth: true })`，随后对 staging 再做 `session/new` 探活；
  - staging 探活成功后：若旧 profile 有主 `.info`，先对**旧 profile** 执行 `runAcpLogoutBestEffort`（`initialize` + `logout`，5s 超时；**不调用 `authenticate`**），再清旧凭据、复制 staging auth、合并 localStorage、删除 staging、置 `connected_verified`。
- **没有账号身份比较**：同账号强制重登也会先登出旧 profile；若服务端按账号共享会话/刷新令牌，或 Windows 占用导致替换/合并阶段失败（旧凭据已清、旧会话已尝试吊销，而 catch 中删除 staging），可能造成远端失效/本地登出。静态无法证明服务端注销粒度，需 Phase 1 冒烟第 3 项专门测同账号完整重登。相关策略问题见 §3 Q5。

### 1.5 `reconciledAt` 与 JSONL 账本扣减 — 确认存在重复扣减边界，需 Neon 决策

- `reconcileManual()`（`oauthCredits.ts`）只做：设置 `remainingCredits` / `expiringSoon` / `note` / `freeQuotaPercent`，写入 `reconciledAt = now` 与 `source = 'manual_reconcile'`；**不读取/标记任何 JSONL 记录**。
- `applyJsonlLedger()` 逐条用 `ledgerSeen` 去重后，对所有新记录：
  - 累加 `todayActualCreditsCents` / `todayOriginalCreditsCents`、`spentTodayCredits` / `spentMonthCredits` / `spentTodayOriginalCredits`；
  - 若 `remainingCredits` 有限则继续扣减，且 `newActualCents > 0` 时调用 `deductPackageCredits(newActualCredits)`；
  - **完全不比较记录时间与 `reconciledAt`**。
- `workbuddyJsonlLedger.ts` 的解析结果 `WorkbuddyJsonlUsageRecord` 当前字段为 `{ dedupeKey, requestId, sessionId, credit, originalCredit, creditCents, originalCreditCents, lineIndex, model? }`，**没有解析顶层 `timestamp`**（真实 JSONL 有该字段，契约 §0.2 已注明，但契约 §1 的接口没定义它）。
- **场景**：任务在手动校准前已产生部分/全部 turn，但在校准之后才走到 `taskManager` 退出钩子；此时 `recordWorkbuddyJsonlUsage()` 用整个 session 的所有 records 调 `applyJsonlLedger()`，此前未入账的记录会再次从校准后的 `remainingCredits` / packages 扣减，`spentToday` 也重复增加。
- **结论**：Neon 指出的风险实际存在。修复需要契约增补（给 record 增加 `timestampMs` 并按 `reconciledAt` 锚点决定是否扣余额/package，同时明确 `ledgerSeen`、`todayActual`、`spentToday` 是否仍累加），倾向先由 Neon 确认语义再改，见 §3 Q2。

### 1.6 `actualCredits = 0` 的 HUD 回退 — 已确认修复正确

- `oauthCredits.getQuadState()`（约 L1235-1240）：
  ```ts
  const actualCents = snapshot.todayActualCreditsCents ?? 0;
  const creditSource = snapshot.creditSource ?? this.data.creditSource;
  const jsonlActual = creditSource === 'jsonl_ledger' || actualCents > 0;
  const todayActualCredits = jsonlActual ? actualCents / 100 : snapshot.todayUsage.estimatedCreditsSpent;
  ```
  当 `creditSource === 'jsonl_ledger'` 且 `actualCents === 0`（免费模型）时返回数值 `0`，不会回退到估算。
- `src/hud/providerCards.ts`（约 L1175-1181）：
  - `finiteP1(value)` 对有限数字（包括 `0`）返回原值；外层 `??` 只在 `null/undefined` 时回退，最后兜底 `0`，不会出现 `0` 被忽略或 `null.toFixed`；
  - `reconciledAt` 有效时渲染 `基于 MM-DD 校准`，否则 `未校准`（`data-agy-wb-credits-calibrated="uncalibrated"`）；
  - P1 HUD 单测覆盖有限额度/日期/空值/免费额度显示。
- **`ledgerSeen` 淘汰风险**：实现符合契约 §1（`LEDGER_SEEN_MAX_AGE_MS = 7 天`、`LEDGER_SEEN_MAX_ENTRIES = 5000`，加载与写入后都过 `sanitizeLedgerSeen`）。正常重试幂等已有测试（含新 driver 重读同一 session）；但若同一 session JSONL 在超过 7 天后再次被重读，或 5000 条上限淘汰了老 key，老记录会再次入账。`taskManager` 每次 attempt 会对整个当前 session summary 调用 `applyJsonlLedger`，所以“超长/跨周恢复的同一 session”是真实边界。见 §3 Q3。

### 1.7 `rawUsage.quota.percent` 方向与 `reset_at` — 契约 §0 已有真实样本证据

- 见 §0.1 第 2 点：真实 3,826 行扫描确认 `percent` 是已消耗百分比、`reset_at` 是 Unix 秒字符串；`workbuddyJsonlLedger.ts` 用 `clamp(100 - percent)` 并转 ISO；单测 `maps free quota consumed percent to remainingPercent and ISO resetAt` 与 `persists free quota with remainingPercent and resetAt ISO` 覆盖。
- 仍建议保留 Neon 的 Phase 1 冒烟项 6（CN/INTL 各连续两次确认单调方向与重置时间显示）。

### 1.8 `probe()` 清理与并发互斥 — 清理覆盖所有结算路径；任务互斥缺失

- **清理**：`probeWorkbuddyAcp()` 硬超时默认 15s；`complete()` 在每个结算路径（成功、RPC error、exit、spawn error、timeout）中都会：清 timer → `killChildTreeBestEffort()`（Windows `taskkill /PID /T /F` 兜底 + `child.kill('SIGKILL')`）→ 若 `sessionId` 已解析则 `cleanupProbeSessionJsonl()`（只在 `<profileDir>/.codebuddy/projects` 深度 ≤4 按精确 `<sessionId>.jsonl` 删除，且 sessionId 过正则白名单）→ resolve。不是 JS `finally`，但等价覆盖所有 settle 路径；无残留探测 JSONL 的单测通过。
  - 小残留：`<profileDir>/.probe-cwd` 目录会被创建但从不删除（空目录，不属于 `.codebuddy/projects`，不参与账本扫描）；如需可后续顺手清理。
  - 探测链路只发 `initialize` + `session/new`；旧 profile 登出只发 `initialize` + `logout`；全程无 `authenticate` 调用。
  - INTL 环境在 `buildAcpSpawnEnv()` 中删除 `CODEBUDDY_INTERNET_ENVIRONMENT` 与 `CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT`，CN 显式置 `internal`。
- **互斥**：
  - `authLogin()`：全局 `activeLoginLease`（跨 CN+INTL 单飞）+ `activeLoginSources`，重复登录返回 `deduped:true`；未检查进行中的 logout；
  - `authLogout()`：per-source `activeLogoutSources` 防重入，登录中拒绝（`login_in_progress`）；
  - `authProbe()`：**不检查** login/logout 锁；
  - **与 `taskManager` 活跃任务没有任何互斥**：认证服务、HTTP 路由、customIpc 均未查询活跃任务；任务运行中点登出/切换账号仍可能抽走/改写正在使用的 profile 凭据/localStorage。Phase 1 冒烟第 5 项明确要求“非活跃任务期间”执行登出；是否要在 P1 加硬互斥或留到 `REQ-002` 见 §3 Q4。

### 1.9 `customIpc` legacy silent login 回退 — 已加 hub 空值防护

- 正常运行时 `createHubRuntime()` 必然构造 `workbuddyAuth`（`src/hub/index.ts` L998-1009），`desktop.ts` 注入 `openExternal` 后传入。
- 修复前：`hub:open-provider-login` 在 `getHub()` 为 null 时没有提前返回，会一路走到 `launchWorkbuddySilentLogin()` legacy 分支；虽然 `launchWorkbuddySilentLogin` 自身已有单飞（`activeSilentLogins`）和已登录短路（`cliSubagent.ts` L2273-2303），仍属于 hub 初始化失败时的静默回退。
- 修复后：入口 `const hub = getHub(); if (!hub) return hubUnavailable;`；仅在 tests/legacy stub 提供 hub 对象但缺少 `workbuddyAuth` 时保留旧回退（符合契约 §5）。

---

## 2. `scripts/deploy.mjs` 片段与现场部署/恢复核查（回应 Neon 末尾请求）

### 2.1 Neon 请求核对的关键片段

```js
// scripts/deploy.mjs — preflight()（L355-L394 核心逻辑）
const dist = path.resolve(options.dist || path.join(PROJECT, 'dist'));
let vendorFiles = files;
if (!options.restore) {
  for (const item of REQUIRED_BUILD_FILES) {
    const filename = path.join(dist, item);
    if (!exists(filename) || !fs.statSync(filename).isFile() || fs.statSync(filename).size === 0)
      fail('BUILD_MISSING', `Missing compiled patch ${filename}. Run npm ci and npm run build first.`);
  }
  // 只有当 state.patched 与当前安装指纹完全一致时，才使用已验证的原始备份作为 vendor 源
  if (state && equal(state.patched, current)) {
    vendorFiles = locations(verifyBackup(state));
    info = inspectArchive(vendorFiles.archive);
  }
  runtimePatch = planRuntimePatch(
    (name) => extractFile(vendorFiles.archive, name),
    (name) => fs.readFileSync(path.join(dist, name)),
    options.userDataDir,
  );
}
if (options.restore && (!state || !equal(state.patched, current))) {
  fail('RESTORE_REFUSED', 'The current app does not match this installer’s last patched archive, unpacked files, and binary. An app update or external change must not be overwritten.');
}
```

```js
// scripts/deploy.mjs — CLI（L706-L730）
export function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--resources') { /* 需要路径 */ options.resources = argv[++index]; }
    else if (arg === '--check') options.check = true;
    else if (arg === '--restore') options.restore = true;
    else if (arg === '--patch-language-server') options.patchLanguageServer = true;
    else if (arg === '--skip-hub-setup') options.skipHubSetup = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else fail('USAGE', `Unknown argument: ${arg}`);
  }
  if ((options.check && options.restore) || (options.restore && options.patchLanguageServer))
    fail('USAGE', '--check/--restore and --restore/--patch-language-server cannot be combined.');
  return options;
}
// Usage: node scripts/deploy.mjs [--resources PATH] [--check|--restore] [--patch-language-server] [--skip-hub-setup]
// Close Antigravity before applying/restoring; reopen it manually afterward.
```

- 部署流程（`deploy()` L573-609）：`--restore` 走 `verifyBackup(state)` → 复制原始备份；正常部署走 `info.vendorFiles.archive` 解包 → 复制 `REQUIRED_BUILD_FILES` 到 `dist/modelPatch/` → 写入 `info.runtimePatch` → 打包后逐文件比对 `dist/modelPatch/<file>` 与源码 `dist/<file>`。
- `--check` 不会写入任何应用文件，但仍会执行 `preflight()`（包括 `planRuntimePatch()` 与 `REQUIRED_BUILD_FILES` 检查），所以构建缺失或 live app 状态不对都会让它 exit 1。
- `scripts/hash_check.mjs` 逻辑：解包 `app.asar` 后检查 `dist/modelPatch/` 下所有 `REQUIRED_BUILD_FILES` 是否与本地 `dist/` 的 SHA256 一致，打印 `MATCH` / `MISMATCH`（不修改文件）。

### 2.2 当前机器只读盘点（未改动任何 live 文件）

| 项 | 实测值 |
| --- | --- |
| Antigravity resources | `C:\Users\Chirnelle\AppData\Local\Programs\antigravity\resources` |
| 已安装版本 | `2.41.1`（`inspectArchive`） |
| deploy 状态目录 | `C:\Users\Chirnelle\AppData\Local\antigravity-add-model\deployments\4779b09590ea36f6` |
| `state.json` | `version=2.41.1`，`backupId=v-2.41.1-542c139ca2ee39c1` |
| `state.original.archive` | `e9b27e4583b0809d7a9b209b09553bb65b31beb0e8b9ebc1857ca0a85fe1f123` |
| `state.patched.archive` | `b0b3703320c9d0ffe2f4ba2f202e736683caab2decafd411a267996b7095958a` |
| 原始备份目录 | `...\backups\v-2.41.1-542c139ca2ee39c1`；含 `app.asar`、`app.asar.unpacked`、`bin`；`archive/unpacked/binary` 三部分均与 `state.original` 匹配（原始归档 7,675,748 B，mtime 2026-12-15T03:25:00Z） |
| 当前 live `resources\app.asar` | SHA256 `ed9284db126c02bf95d8c28cbe5e11fcfc3c9c0926e827ae09971ddcb08335f1`，10,869,184 B，mtime 2026-12-17T14:59:36.982Z（P0 补丁态） |
| `resources\app.asar.advisor.bak` | SHA256 `b0b3703320c9d0ffe2f4ba2f202e736683caab2decafd411a267996b7095958a`，10,855,752 B，mtime 2026-12-17T14:59:36.969Z —— **恰好等于 `state.patched.archive`** |
| 其余 resources | `app.asar.unpacked` 与 `bin/language_server.exe` 指纹均与 `state.patched` 一致；仅 `app.asar` 与 `state.patched` 不一致 |
| `inspectForUpdate()` | 抛出 `RESTORE_REFUSED`（因当前 archive ≠ `state.patched`） |
| `node scripts/deploy.mjs --check` | exit 1：`UNSUPPORTED_RUNTIME: dist/main.js: already patched; use the verified original archive for this version.` |

**根因修正**：不是简单的“缺少原始备份/版本不匹配”，而是 **deploy 状态记录的 `patched` 指纹是旧补丁态 `b0b370…`（现存于 `app.asar.advisor.bak`），P0 部署把 live `app.asar` 改成了 `ed9284…` 但没有同步 deploy.mjs 的 state**。因此：
- `preflight()` 判断 `state.patched !== current`，不采用 `verifyBackup(state)` 的干净原始备份，而把已打补丁的 live `app.asar` 当成 vendor，触发 `UNSUPPORTED_RUNTIME`；
- `--restore` 也被 `RESTORE_REFUSED` 保护拦住；
- 干净原始 2.41.1 备份本身**完整且哈希匹配**（Branch A 的备份条件满足），但自动恢复路径被指纹保护挡住。

### 2.3 待用户/Neon 确认的恢复与部署方案（未执行）

> 任何 live 操作前必须先关闭 Antigravity，并另存带时间戳的完整回滚快照：当前 P0 版 `resources/app.asar`（及 `app.asar.unpacked`、`bin/language_server.exe`）、`hub-state.json`、`workbuddy-*-credits.json`、`workbuddy-*-models.json`、`hub/profiles/{wb-cn,wb-intl}/auth/`、以及当前 deploy state/`.advisor.bak`。以下均需用户明确批准，不要直接绕过保护。

- **方案 A（利用 deploy.mjs 原生 repeated-patch 路径，最小外部恢复步骤）**
  1. 备份当前 P0 live 文件与状态（见上）。
  2. 将 `resources/app.asar` 用 `resources/app.asar.advisor.bak` 替换（仅 archive；其 SHA 等于 `state.patched.archive`；unpacked/binary 已匹配），使 live 回到 deploy 记录的一致指纹；
  3. 只读验证 `inspectForUpdate` 返回 managed / `fingerprint(resources)` 等于 `state.patched`；
  4. 已执行 `npm run build`（76 个产物齐全），运行 `node scripts/deploy.mjs --resources "C:\Users\Chirnelle\AppData\Local\Programs\antigravity\resources" --check`（此时会从 verified original backup `e9b27e…` 规划 P1，预计不再报 `UNSUPPORTED_RUNTIME`）；
  5. 确认无活跃 WorkBuddy 子任务后执行 `node scripts/deploy.mjs --resources "C:\Users\Chirnelle\AppData\Local\Programs\antigravity\resources"`（默认还会同步 Hub MCP/plugin；不想动可用 `--skip-hub-setup`）；随后 `node scripts/hash_check.mjs` 应 `MATCH` 且 `checked=76 mismatched=0`。
  6. 回滚：若启动异常，关闭 Antigravity，恢复第 1 步 P0 `app.asar`/state/profiles 快照。
- **方案 B（官方干净基线重装，最保守）**
  - 关闭 Antigravity，用同版本 2.41.1 干净安装/官方提取物替换 `resources`（或按 Neon 要求走官方同版本安装包提取并校验），确认 `deploy.mjs --check` 不再 `already patched`，再 `npm run build` → `deploy.mjs` → `hash_check.mjs`。
- **注意**：不要直接把原始备份 `backups/.../app.asar` 覆盖到 live 而不清理 deploy state/未校验；也不要对当前不匹配的 state 直接跑 `--restore`（当前会拒绝，且应保持保护不绕过）。

---

## 3. 待 Neon / 用户确认的问题

1. **Q1（部署恢复路径）**：当前 clean original 2.41.1 备份完整，但 live archive 与 `state.patched` 不一致（`.advisor.bak` 正是旧 `state.patched`）。是否批准**方案 A**（先备份 P0，再用 `.advisor.bak` 对齐 state → `--check` → `deploy.mjs` 重复补丁安装 P1），还是选择**方案 B**（官方干净 2.41.1 重装后部署）？Deploy 时是否要带 `--skip-hub-setup`？确认后由用户批准关闭 Antigravity 执行。
2. **Q2（`reconciledAt` 与账本扣减语义）**：契约 §1 的 `WorkbuddyJsonlUsageRecord` 没有时间戳，也无锚点规则；建议升级契约 v1.1：解析真实 JSONL 顶层 `timestamp` 为 `timestampMs`，对 `timestampMs <= reconciledAt` 的未入账记录只写 `ledgerSeen`/（可选）计入今日用量，不再从手动校准后的 `remainingCredits`/package 扣减；`> reconciledAt` 的新增记录正常扣减。或者采用“校准前先对当前活跃 session 调一次 `recordWorkbuddyJsonlUsage` 再设基线”的方案。Neon 倾向哪种？还是接受为已知边界并登记新 REQ？
3. **Q3（`ledgerSeen` 淘汰）**：是否维持契约 §1 的 7 天/5000 条上限（接受超长/恢复 session 重读的极低概率重复计费），还是改成按 `sessionId` 保存高水位（如最大已处理 `lineIndex`/记录数或摘要）并只淘汰已完成 session？
4. **Q4（活跃任务互斥）**：是否要求在 P1 给 auth 服务加 `taskManager` 活跃任务检查（有运行中 WorkBuddy 任务时拒绝/排队 `logout`、`switch-account/login`，甚至 `probe`），还是留在 `REQ-002` 的多会话并发设计里统一处理？若加，返回错误码与 HTTP 状态偏好？（当前仅有 login 全局单飞 + logout per-source 防重入；probe 未与 login/logout 互斥。）
5. **Q5（同账号强制重登）**：当前 `forceReauth` 在 swap 前对旧 profile 执行 ACP logout，且无账号身份比较。能否用实机冒烟确认 logout 仅吊销旧 token（不牵连新 staging token）？是否要改成：先用约 5s 超时探活旧 session / 比较 `.info` 中的账号标识，同账号直接替换而不先远端 logout；或先备份旧 profile、swap 成功后再异步 logout 旧 profile 副本？Windows 文件占用下对失败回滚有何优先要求？
6. **Q6（模型目录）**：确认将 ACP `availableModels` 的持久化/与 `product*.json` 合并/HUD 刷新留给 `REQ-003`（Wave 1A），P1 不追加代码；`httpRoutes` verify 响应保持契约 §5 的 `{ ok, result, auth, quad }`（`models` 在 `result.models` 内）是否符合 Neon 预期？
7. **Q7（推进顺序）**：是否严格按 Neon 的 Wave 1A（REQ-003/002）→ Wave 1B（REQ-005/011/001）→ Wave 2 顺序执行？还是把零耦合的 `REQ-005`（Solo 按钮）/ `REQ-001`（Dock 灯效）提前与 Wave 1A 并行（用户之前也较关注界面体验）？
8. **Q8（需求状态）**：同意 P1 实机冒烟通过前 `REQ-001`–`REQ-011` 保持「待处理」，`REQUIREMENTS.md` 暂不写入 P1 baseline；本轮的 `dist` 构建产物与白名单改动也暂不提交，待冒烟一起按建议的两笔提交拆分？

---

## 4. 当前结论

- 相对 Neon 的 `WARN`：**白名单缺口已修复并经构建/单测验证；HTTP 防护、`actual=0` 显示、probe 清理（除 `.probe-cwd` 空目录外）均已核实符合要求；`legacy` 回退已加 hub 空值保护。**
- **仍未闭环/阻塞部署**：
  1. 模型目录持久化确认留在 `REQ-003`，不属于 P1 完成项；
  2. `reconciledAt` 重复扣减边界、`ledgerSeen` 淘汰边界、活跃任务互斥、同账号 staging 旧会话吊销风险属于代码/契约级未决项（待 Neon 回答 Q2–Q5）；
  3. 当前 live `app.asar` 与 deploy state 指纹不一致导致 `deploy.mjs --check/--restore` 按设计拒绝，需用户批准方案 A/B 并关闭 Antigravity 后，才能进入 Phase 0 构建部署与 Phase 1 八项实机冒烟；
  4. `REQUIREMENTS.md` 保持原状态，待冒烟完成后补 P1 baseline 检查点。
