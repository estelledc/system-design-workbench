# Bounded Autopilot runtime

控制器只管理边界、固定本地 check 与证据状态。`autopilot.mjs` 不调用 Agent，也没有通用代码生成或 `repair` 命令：`claim` 预检并跑 baseline，外部 worker 在 `RUNNING` 或 `REPAIR_AUTHORIZED` 后改代码，`verify` 审计完整 Git diff 并跑 acceptance。单独的 stdout-only `produce-codex` adapter 只有在 TaskSpec 显式授权时才调用 Codex，而且只允许它写隔离 clone；主仓仍由既有 prepare/executor 合同接管。`bound-patch-v1` 与经过来源绑定的 `prepared-bound-patch-v1` 允许 source-owned executor 写入已绑定 patch，并可用一个 bounded epoch 编排到人工 review 门。

## 使用

```bash
node scripts/autopilot.mjs inspect SDW-AUTO-001 --root .
node scripts/autopilot.mjs preflight SDW-AUTO-001 --root . --output .autopilot/SDW-AUTO-001
node scripts/autopilot-worker.mjs prepare <manual-intent-id> --root . --patch /path/to/candidate.patch
node scripts/autopilot-worker.mjs produce-codex <codex-intent-id> --root .
node scripts/autopilot-worker.mjs advance SDW-AUTO-001 --root . --patch /path/to/bound.patch
node scripts/autopilot.mjs claim SDW-AUTO-001 --root .
node scripts/autopilot-worker.mjs apply-patch SDW-AUTO-001 --root . --patch /path/to/bound.patch
node scripts/autopilot.mjs status SDW-AUTO-001 --root .
node scripts/autopilot.mjs verify SDW-AUTO-001 --root .
node scripts/autopilot.mjs review-record SDW-AUTO-001 --root . --input /canonical/outside-target/review.json
node scripts/autopilot.mjs review-reject SDW-AUTO-001 --root .
node scripts/autopilot.mjs close SDW-AUTO-001 --root .
node scripts/autopilot.mjs park SDW-AUTO-001 --root . --reason budget-exhausted
node scripts/autopilot.mjs export-closed SDW-AUTO-001 --root . --run <uuid> --output <outside-target-evidence.json>
node scripts/autopilot.mjs verify-export SDW-AUTO-001 --input <evidence-bundle.json>
```

`inspect` 严格读取 `autopilot/project.json` 和 `autopilot/tasks/<id>.json`；`DRAFT` 可以 inspect。输出包含 canonical SHA-256、路径范围、声明的 check ID、预算和权限，但不回显 objective、problem evidence 或 external outcome 等自由文本。

### CLOSED_SNAPSHOT evidence bundle

`export-closed` 只接受指定 task/run 的既有 `CLOSED_SNAPSHOT` archive。它严格重读 archive、terminal 到成功 claim 的完整 previous-receipt 链、最终及历史 rejected acceptance artifacts，并从相应 Git object 中读取 claimed project/TaskSpec 与 prepared intent 的 project/TaskSpec blob preimage。旧 Phase 1 v1 project 中精确的四项字符串 check registry 只在 evidence 读取路径按其历史语义归一化；archive、receipt 和 committed blob 都不改写、不迁移。导出前后会比较目标仓的 HEAD、完整 status 与 `.autopilot/` 内容；输出只能写到目标仓外一个已经存在、lexical path 与 realpath 相同的普通目录，任何 symlink 祖先都拒绝。输出使用 no-clobber 安装，同一输入的 2-space + LF bundle 字节必须完全相同。单 bundle 上限 8 MiB，单对象、decoded aggregate、receipt/artifact/blob 数量和链长也分别受源码上限约束，任何超限都拒绝而不是截断。

`verify-export` 只读取一个 bundle，不需要目标仓、`.autopilot/` 或 Git，也不写文件、不调用网络。它拒绝 duplicate key，复算每个内嵌 archive/receipt/artifact/input JSON 的 raw bytes/base64/SHA-256、canonical SHA-256 和 Git blob OID；commit/blob OID 只能是同一种 object format 下精确的 40 或 64 位十六进制。receipt 闭包必须从 generation 2 的 READY claim 开始，apply/verify/close 每次增加 2，review-reject 增加 1，attempt 不超过 TaskSpec 预算；replay 只能引用当时最近一次 rejected snapshot，新的不同 `REVIEW_READY` 才清除该绑定。最终及历史 artifact 和 archive 的 `changes` 都会重新执行 allowed/forbidden/protected/maxChangedFiles/requiresChanges policy。bound/prepared task 的 raw input patch declaration 只在 TaskSpec、apply receipt、后续 executor binding 与 archive 之间闭合；prepared producer 同时绑定该 declaration 与 candidate。candidate 则固定为最终 acceptance artifact 的 `SHA-256(trackedPatchBytes || JSON.stringify(changes))`，并与 apply、后续 executor binding、archive 及 preparation 闭合。成功只表示 bundle 内部一致地描述一个 `CLOSED_SNAPSHOT`；它不重跑 check，也不证明历史进程真的执行过 check。

bundle 明确把 `activeStatePreimageIncluded`、`gitCommitGraphIncluded`、`claimedTreeMembershipProven`、`checksActuallyExecutedProven`、`controllerSourceBound`、`reviewDecisionRecorded`、`reviewerAccepted`、`externalOutcomeAchieved`、`signed`、`attested`、`merged`、`pushed` 和 `released` 全部设为 false。原因是 v1 archive 的 `activeSha256` preimage 在 close 后已删除，bundle 也没有完整 commit/tree object graph；`toolVersion` 不是 controller source pin，close 本身没有记录人类接受决定。因此该文件不是签名、attestation、review、merge、push、上线或业务结果证明。

bundle 包含完整 committed TaskSpec、Git 重新生成的 acceptance tracked patch、untracked file bytes 和全部本地证据链，可能敏感，只能交给可信本地接收者。它不保存 executor 收到的 raw input patch preimage，因此 TaskSpec 中的 raw patch bytes/hash 不能被 acceptance tracked patch 反向恢复或重新验算。exporter 新增的结构化 path 都是 portable repository/runtime path，不新增本机绝对路径；但 tracked patch、untracked bytes 和 TaskSpec 自由文本是 opaque source evidence，本身仍可能含路径、凭证形态文本或业务信息，不能被宣传为已脱敏。bundle 不包含 raw Codex JSONL、raw stderr 或 prompt；prepared TaskSpec 中原有的 bounded producer receipt 仍会作为 committed TaskSpec bytes 的一部分保留。

### Project v2：结构化 review 记录

`system-design-workbench.autopilot-project.v2` 要求 `reviewPolicy.kind=record-before-close-v1`，并在 committed `autopilot/project.json` 中绑定 `autopilot/controller-source.json` 的 raw manifest SHA-256 与 canonical source-set SHA-256。run 的协议在 claim 时由 committed project schema 固定：v2 project 生成的 active、receipt、archive 和 evidence bundle 全部使用 v2；v1 project 继续使用原有 v1 全链，不做原地迁移，也不允许一个 run 混用两套 schema。TaskSpec 仍是 v1。

v2 acceptance 通过后停在 `REVIEW_READY`。此时直接 `close` 会以 `structured-review-required` 拒绝；operator 必须提供目标仓外的结构化 JSON：

```json
{
  "schemaVersion": "system-design-workbench.autopilot-review-input.v1",
  "runId": "<active run UUID>",
  "taskId": "SDW-AUTO-001",
  "reviewSnapshotSha256": "<REVIEW_READY snapshot SHA-256>",
  "disposition": "proceed-to-close",
  "reasonCodes": []
}
```

输入必须是 lexical path 与 realpath 相同、父目录也不是 symlink 的 target 外普通文件，最大 16 KiB，使用严格无重复 key 的 2-space + LF canonical JSON。`runId`、`taskId` 和 snapshot 必须与 active 精确匹配。`proceed-to-close` 的 `reasonCodes` 必须为空；`reject-candidate` 必须提供 1–8 个已排序、唯一且有界的 lowercase reason code。合同不接受 reviewer 姓名、邮箱、自由文本、`accepted` 或其他字段。

成功记录使用以下状态链：

```text
REVIEW_READY
  -> REVIEW_RECORDING
  -> REVIEW_RECORDED
  -> CLOSE_PENDING
  -> CLOSED_SNAPSHOT
```

`REVIEW_RECORDING` 是 crash-recovery latch。操作以 content-addressed、no-clobber 文件保存 review decision、review intent、controller source preimage 集合和 v2 receipt；输入与 controller source 在安装前后都会稳定重读，发生变化即 fail closed。精确重跑只能恢复同一个 pending operation。`reject-candidate` 则从同一个 `review-record` 入口进入 `REPAIR_AUTHORIZED`，预算或 verification attempts 耗尽时进入 `FAILED`；旧 `review-reject` 只服务 v1 run。v2 的 `REVIEW_READY`、`REVIEW_RECORDING`、`REVIEW_RECORDED` 与 `CLOSE_PENDING` 都不能用 `park` 绕过 review/close 收口。

controller source preimage 从实际加载 `src/autopilot-runtime.js` 的 canonical controller repository root 读取，不从 target root 读取。当前 source set 明确覆盖 `package.json`、CLI entrypoint、runtime、spec、public API 与版本文件；`node scripts/controller-source-manifest.mjs --write` 确定性重建 manifest 并同步 project pin，`--check` 只读检查 drift，`npm run check` 已包含这项门禁。manifest、单文件、总 source 与 bundle 都有固定大小和数量上限，source path 必须是 portable regular file，symlink、缺项、多项、hash drift 或读取期间变化均拒绝。

v2 `close` 只消费 `proceed-to-close` 的 `REVIEW_RECORDED`。它会重新验证 frozen acceptance artifact、review decision/intent、当下 controller source 与 close intent，再把 final verify receipt 和 review receipt 分开写入 archive。最终 live diff 仍必须匹配 frozen artifact；和 v1 一样，成功封闭的是 snapshot，不表示返回时 worktree 被锁住。

v2 evidence bundle 在 v1 字段之外增加 `reviewDecisions`、`controllerSources`、`reviewIntents` 和 `closeIntents`。离线 verifier 会验证 content hashes、previous-receipt 顺序、review disposition、snapshot、archive receipt 分工、project pin、source preimages 与 operation intent 的内部闭包。其边界只有以下两项为 true：

- `reviewDecisionRecorded`
- `reviewGateControllerSourceManifestBound`

`lineageControllerSourceManifestBound`、`controllerExecutionProven`、`controllerGitMembershipProven`、`reviewerAccepted`、`humanPresenceProven`、`reviewerIdentityRecorded`、`reviewAuthorizationProven`、`externalOutcomeAchieved`、`signed`、`attested`、`merged`、`pushed` 和 `released` 全部为 false。也就是说，bundle 能证明某份 operator-supplied 决定绑定了 frozen snapshot，并证明 review gate 所引用的源码 preimage 与 committed project pin 闭合；它不能证明输入者是谁、是否为人、是否有授权、OS 实际执行了这些字节、这些字节属于某个 Git commit，或产品已被接受、合并、推送、发布。

TaskSpec 的 `execution.kind` 必须显式选择以下合同之一：

- `external-worker-v1`：外部 writer 流程，`authority.applyPatch=false`，需要 change 时至少保留两次 verification；
- `bound-patch-intent-v1`：只能是 `DRAFT`、没有 patch 绑定、`invokeAgent/network/applyPatch=false`、verification 恰好一次；它只声明“允许手工 prepare 生成候选”，本身不可 claim 或执行；
- `codex-patch-intent-v1`：只能是 `DRAFT`、没有 patch 绑定，并且精确要求 `invokeAgent=true`、`network=true`、`applyPatch=false` 与一次 verification；它只授权固定 Codex producer，不授权 claim、patch apply、commit 或 push；
- `bound-patch-v1`：直接人工绑定的 one-shot patch，必须有 SHA-256、精确字节数、`authority.applyPatch=true` 和一次 verification；
- `prepared-bound-patch-v1`：由 prepare 从 committed intent 封闭派生，除上述 patch 绑定外还持久化 source HEAD、project/intent blob 与 canonical hash、候选 snapshot，以及 `producer=null` 或严格 Codex producer receipt；它总会降权为 `invokeAgent=false`、`network=false`、`applyPatch=true`。

`write:true` 本身绝不授权 Agent 或 executor；只有 `invokeAgent=true` 才能进入 producer，只有 `applyPatch=true` 才能进入 executor。project 的 `maxPatchBytes` 还会施加源码固定的 4 MiB 绝对上限；两种 bound patch 被 reviewer 拒绝后都直接失败，不会进入一个没有新 patch 权限的伪 repair 状态。

### Codex 候选 producer

`autopilot-worker produce-codex` 只接受 clean HEAD 中的 `DRAFT codex-patch-intent-v1`，CLI 不接受 model、command、prompt、URL、patch 或 output 参数。project 固定 producer ID、Codex CLI 版本、adapter 文件 SHA-256、超时、输出上限和可选 `promptContract`。缺少该字段的历史 project 精确沿用 `system-design-workbench.codex-producer-prompt.v1`，不改变旧 prompt hash 或 v3 离线 lineage；新 project 可显式选择 v2。v2 要求 producer 修改前运行 TaskSpec 引用的 baseline recipe，结束前按 project 中的结构化 recipe 运行 baseline 与 acceptance checks 并全部通过，还要删除本轮产生的 ignored/cache/coverage/build/temp 工件，只留下 allowed scope 内的预期源码与测试改动。该约束提高候选交付质量，但 receipt 仍不证明模型真实执行过命令，可信 executor 会在安装后重跑门禁。

生产命令固定使用 `codex -a never exec --ephemeral --ignore-user-config --sandbox workspace-write --json`；Codex 的工具沙箱额外设置 `network_access=false`，但外层 Codex 进程仍需使用 TaskSpec 的 `network=true` 联系模型服务。这里的字段是显式权限和运行合同，不是 OS 级“绝不联网”证明。

producer 在 mode 0700 临时目录中创建两个 `--no-local --no-hardlinks` 私有 clone，并 detached checkout 已绑定 source HEAD。Codex 进程的 `TMPDIR/TMP/TEMP` 被重定向到同一私有临时根，不继承调用者 temp 路径；Agent 的产品工作区仍只有 agent clone。进程退出后，agent clone 的 `.git`、config、hooks、index、objects 和 HEAD 全部丢弃，再换入第二个未暴露给 Agent 的 audit clone Git 元数据。可信 re-index 只接受 scope 内普通文件，拒绝 symlink、gitlink、ignored/protected/forbidden/out-of-scope path、mode 或路径别名，并连续两次导出相同 bounded binary patch 与 snapshot 才继续。最终 patch 还会重新进入 source root 上既有 prepare 预演；主仓 worktree、HEAD、输入绑定和 `.autopilot/` 在前后必须不变，整个私有临时根无论成功失败都会删除。

`HOME/CODEX_HOME` 只保留给可信 Codex CLI 读取现有认证；adapter 不把它们声明为 Agent writable root。`--ephemeral` 禁止会话持久化，但本合同不声称 Codex CLI 自身绝不会维护认证或缓存状态；零写声明只覆盖 source repository、Autopilot runtime、TaskSpec 安装、patch apply、commit 和 push。

receipt 不保存原始 prompt、Codex JSONL、stderr 或临时路径，只保存有界 hash、bytes、事件摘要和 process outcome。它绑定 source HEAD、project/task blob 与 canonical hash 的聚合 digest；prepare 还会从当前 committed source 重建同一确定性 prompt 并核对 prompt、patch、bytes 与 candidate snapshot。project 的 executable hash 能让固定 producer 拒绝 PATH 中不匹配的 adapter，但 receipt 仍只是本地、self-reported 的结构化证据，不是签名 attestation 或不可伪造的 binary authenticity。能修改本地代码或 TaskSpec 的人也能伪造本地证据；关键结果仍需直接后继 commit 谱系、独立 review 和远端 Git 证据。

成功 stdout 是一个 `CANDIDATE_PRODUCED_NOT_AUTHORIZED` envelope，包含完整 `readyTask`、`patchBase64` 和 producer receipt，并声明 repository/runtime writes、task install、patch apply、commit、push 均为 false。完整 TaskSpec、任务描述和 patch 都可能敏感，stdout 只能交给可信本地编排器，不能默认上传日志。producer 成功不表示产品改动已执行、reviewer 已接受或 external outcome 已完成。

### 候选准备门

`autopilot-worker prepare` 只接受 clean HEAD 中的 `DRAFT bound-patch-intent-v1` 和一个本地 patch。它稳定有界读取 patch，以捕获的 source HEAD OID 而非可变的字面 `HEAD` 初始化临时 index/object directory，完成与 executor 相同的 delta、mode、ignore、protected/forbidden/allowed、realpath 与 changed-file 预演，再做末尾 clean HEAD、source blob 和字段级封闭映射复查。所有 Git 子进程固定 `GIT_NO_LAZY_FETCH=1`；partial clone 缺对象时直接失败，不能通过 promisor remote 补取并写真实 object database。它不创建 `.autopilot/`，不写仓库或输出文件，不安装 TaskSpec，不运行 check、模型或网络，也不 commit/push。

成功 stdout 是单个 JSON envelope，状态固定为 `PREPARED_NOT_AUTHORIZED`，并明确 `executionAuthorizedByPreparation=false`、`repositoryWrites=false`、`runtimeWrites=false`。envelope 包含完整 `readyTask`，因此也包含 intent 中的 objective、problem evidence 与 external outcome；它只能写入可信本地目的地，不能当成适合上传到日志的脱敏摘要。`ok=true` 只表示候选编译与预演成功，不是执行授权、任务完成或 reviewer 接受。

安装是 prepare 之外的显式人工/外层编排动作：先审查 envelope，再把其中未经改写的 `readyTask` 作为 source intent 的直接后继 commit 安装到同一 TaskSpec 路径；这个 commit 的整棵树只允许该 TaskSpec 一个 `M` 变化。`claim` 与 patch preflight 会从 source HEAD 的绑定 blob 重读 intent，重建封闭转换，要求当前 HEAD 只有这一个父提交和这一个树变化，并用安装后 HEAD 重新预演同一 patch；candidate snapshot 不一致就拒绝。因此 stdout 不能被搬到另一条分支、夹带其他改动、跨多个 commit 或修改合法但未授权的 paths/checks/budget 后继续执行。TaskSpec 安装和 commit 仍不属于控制器权限。

`autopilot-worker apply-patch` 与 `advance` 都不是模型调用或通用 Agent runner。它们只使用源码固定的 `git-apply-index-v1`：用 `O_NOFOLLOW | O_NONBLOCK` 和前后 fstat 有界读取 patch，核对 TaskSpec digest/bytes，再用独立临时 index 与临时 object directory 从 claimed HEAD 预演；真实 object store 只作为只读 alternate，策略拒绝不会留下候选 blob。候选路径、mode、symlink/gitlink、ignore、protected/forbidden/allowed、Unicode/case alias、submodule 与 changed-file budget 在产品写入前检查。所有 Git 调用使用最小环境，屏蔽调用者的 repository/config 重定向，关闭 fsmonitor 与 hooks；实际写入固定使用无 shell、无网络授权、无任意 argv 的 `git apply --index`，不 commit、不 push。apply/advance stdout 和 runtime receipt 只记录 digest、bytes、executor ID、候选 snapshot 与有界命令摘要，不记录 patch 绝对路径或原文；`prepare` 的完整 TaskSpec stdout 是上一节说明的显式例外。这里的最小 Git 环境不是 OS 网络沙箱，也不把“未授权网络”夸大成系统级不可联网。

bound patch 先持久化 `EXECUTING` latch，再写 index/worktree，完成后安装 append-only apply receipt 并进入 `EXECUTED`；它只有一次 patch 输入和一次 verification，没有 repair patch。`EXECUTING` 崩溃后，同 digest 重跑只接受两种状态：live tree 仍 clean 时执行一次，或 live diff 与预演 candidate 完全一致时复用/安装 receipt；partial/其他 diff、receipt collision 或 binding drift 都 fail closed，不覆盖、不回滚。bound-patch verify 只接受 `EXECUTED`；external-worker 生命周期仍从 `RUNNING`/`REPAIR_AUTHORIZED` verify。

`advance` 是一次有限 epoch，不是常驻循环。它最多执行 `patch preflight → claim/recover → apply/recover → verify/recover`，随后必须停在 `REVIEW_READY`；它不调用 `close`、`review-reject` 或 `park`。从 `IDLE`、`CLAIMING`、`RUNNING`、`EXECUTING` 继续时必须提供同一 local patch；从 `EXECUTED`、`VERIFYING` 或已经到达 `REVIEW_READY` 继续时不再需要 patch。patch preflight 在创建 runtime state 前完成 digest/bytes 与完整候选策略预演，因此坏输入不会留下 `CLAIMING`。`FAILED`、`NO_DELTA`、`REPAIR_AUTHORIZED`、`CLOSE_PENDING` 会原样停止并返回固定 `stopReason`，不会猜测下一步或扩大权限。`transitions` 只列固定 operation/state/receipt/code，不记录 patch 路径或内容。

`preflight` 只接受 `READY`。成功还要求：

- `--root` 是 Git 顶层目录，且存在 HEAD；
- tracked、untracked 和 submodule 状态全部干净；
- 实际读取的 project/TaskSpec 是 HEAD 中的普通 blob，工作树字节与 HEAD blob 完全一致；
- allowed path 经过 NFC/case-fold 冲突检查，现存路径及祖先的 realpath 不越界；解析后的目标仍须落在 allowedPaths，且不能指向 forbidden/protected path；
- allowed path 及其目录探针不被 Git ignore 规则覆盖；
- 输出位于仓库外，或位于被 Git 忽略的 `.autopilot/`；
- `receipt.json` 不存在，除非显式传 `--force`。

任何门失败都不写 receipt。非 `--force` 使用同目录临时文件加 hard-link no-clobber 安装，竞争者不能覆盖先到的 receipt；不支持同目录 hard link 的文件系统会 fail closed。成功 receipt 使用 `system-design-workbench.autopilot-preflight-receipt.v1`，固定声明 `state: preflight-passed`、`execution: not-attempted`、`taskChecksExecuted: false`、`taskChangesApplied: false` 和 `gitPreflightExecuted: true`。`worktreeCleanAtLastCheck` 只描述写 receipt 前最后一次 Git 检查，不声称检查与安装原子一致。它只证明预检通过，不证明任务执行、写入、完成或被 reviewer 接受。

## TaskSpec 边界

`autopilot/task.schema.json` 描述公开 JSON 形状、字段类型和静态边界；stop condition 是最多 80 字符的 lowercase reason code。运行时在此之上应用项目硬上限、固定目录/check、NFC + case-fold 路径冲突、protected path 和 realpath 策略；不要把 schema 单独当成写权限判定器。

TaskSpec 只能引用 `project.json` 中已登记的 check ID，不能注入 command、shell、env、cwd、stdin、timeout 或 argv。每个 Git 根目录都用自己的 committed `autopilot/project.json` 绑定严格 check recipe；控制器读取目标根的配置，而不是把 System Design Workbench 的命令写死在控制器源码中。支持的 recipe 只有：

- `allowed-js-syntax-v1`：控制器从 allowed paths 动态选择已存在的 `.js` / `.mjs` 文件，逐一运行 `node --check`；
- `argv-v1`：project 提供有界、非空、无控制字符的 argv 数组和 timeout，首项必须是便携 executable name；`node` token 固定映射到控制器自身的 `process.execPath`，其他 executable name 由 operator 的 `PATH` 解析；不接受独立 shell 字符串或 project 自定义 env/cwd/stdin。

System Design Workbench 当前的 committed project registry 保留四个 recipe：

- `syntax-check`：对 allowedPaths 中已存在的 `.js` / `.mjs` 文件逐一运行 `node --check`；
- `transform-cli-test`：`node --test tests/transform-cli.test.mjs`；
- `node-test`：`node --test`；
- `project-check`：`node scripts/check.mjs`。

所有子进程固定 `cwd=目标 Git root`、Node `spawnSync` 选项 `shell=false`、`stdin=ignore`，并在继承 operator 环境时强制 `GIT_TERMINAL_PROMPT=0`。这里的 `shell=false` 只表示控制器不把 recipe 拼成隐式 shell 命令；受信的 committed recipe 仍可显式选择 `sh -c`、Python、Make 等解释器或工具，这些下游工具也可能自行启动 shell。这是 target project owner 与 operator 共同信任的执行面，不是 TaskSpec 权限，更不是 shell sandbox。源码把每个 stdout/stderr 捕获限制在约 64 KiB；测试 override 只能收紧，不能扩大。实际 timeout 使用 `min(recipe timeout, 剩余 absolute deadline, 测试 override)`，所以全局预算始终优先，耗尽就停止后续 check。System Design Workbench 的四个 recipe timeout 分别是：`syntax-check` 15 秒、`transform-cli-test` 60 秒、`node-test` 180 秒、`project-check` 300 秒。receipt 和 `inspect` 都不回显 argv；只保存或展示 check ID、kind、argc/canonical argv SHA-256，以及执行结果中的退出/信号/超时/耗时、process-level `outputLimitExceeded`、stdout/stderr 各自的 `capturedBytes` 和 captured-prefix SHA-256。`outputLimitExceeded` 只说明至少一个进程输出流触发总捕获上限，不给单个 stream 编造完整性结论；这些 SHA-256 只绑定已捕获前缀，不代表完整输出。deadline 不包住本地 Git/fs 状态收口，后验 diff、HEAD 和 receipt 操作不是硬 wall-clock timeout。

目标仓的 `projectHash` 绑定目标根 normalized committed project（包括 recipe），独立的 `taskHash` 绑定 TaskSpec，input bindings 再绑定两者的 committed blob；任一 recipe 或 TaskSpec drift 都会作为 source binding drift fail closed。但跨根运行的控制器二进制/源码仍属于 operator-trusted 外部执行面，receipt 的 `toolVersion` 只是版本标签，不是控制器源码 pin 或签名证明。`authority.network=false` 只表示 TaskSpec 未授权网络；当前控制器没有 OS 级网络沙箱，不能把它写成子进程绝对无法联网。

allowed path 的 claim 预检覆盖路径本身、通用子路径与已存在祖先，并拒绝 allowed scope 内任何已存在的 ignored 文件。verify 会再次扫描该 scope，因此 claim 后新建的 ignored 文件也不能绕过 diff、文件预算或 receipt。随后控制器合并 HEAD 的 staged/unstaged/delete/mode 变化与未跟踪文件，关闭 rename detection 以同时审计旧/新路径，再用 porcelain 拒绝 conflict、submodule 或无法分类的状态。每个路径依次经过 protected、forbidden、allowed subtree、NFC/case-fold、realpath/symlink 和 changed-file budget 检查；symlink 解析后的目标还要重新通过 allowed/forbidden/protected 策略。receipt 不授予未来写入权限。

## 运行状态与收口

`.autopilot/active.json` 是全仓唯一 WIP。mutating operation 持有原子目录锁 `.autopilot/controller.lock/`；遗留锁不会按 PID 或时间自动抢占。claim 在 baseline 前先保存 `CLAIMING`，baseline 后重新检查 clean tree、HEAD 与静态输入，只有 check 和后验检查都通过才进入 `RUNNING`。确认原进程已退出并清理遗留 lock 后，重跑 `claim`/`advance` 会复用同一 latch：无 claim receipt 时重新执行 baseline，但不新建 run；receipt 已安装时从 `claimedHead` 按绑定 OID 重读并验证 project/TaskSpec，再严格核对 identity、binding、receipt chain 与固定 outcome 后完成 active 切换。`RUNNING` receipt 的 checks 必须完整匹配 claim-bound `baselineChecks` 的顺序、由 claim-bound recipe 推导的稳定 argv label 与 syntax 展开数量，每条 `passed` 还须与 exit/signal/timeout/overflow 字段自洽；Git preflight、clean-tree 与 submodule audit claims 也必须成立。结构合法但成功证据为假的碰撞同样 fail closed。

verify 先原子预留 attempt、保存 `VERIFYING`，acceptance 前后都重新绑定 HEAD/TaskSpec 并审计 diff。合法 `VERIFYING` 重跑不会再增加 attempt；尚无 verify receipt 时重新完成本次验证，receipt 已安装时从 claim-bound Git blobs 恢复声明，再严格核对 previous binding、executor provenance、rejected snapshot chain 与 acceptance artifact 后采用已固定 outcome，不重新运行 check。`REVIEW_READY` receipt 的 checks 必须完整匹配 `acceptanceChecks` 的顺序、由 claim-bound recipe 推导的稳定 argv label、candidate snapshot 下的 syntax 展开数量和单条执行字段一致性，并声明 diff 与 submodule audit 已完成；receipt、artifact 或成功 evidence 不匹配时保持 latch 并 fail closed。acceptance 成功会生成不超过 4 MiB 的 content-addressed `.autopilot/acceptance/<sha256>.json`：它绑定 run/task/project/HEAD、canonical changes、`--binary --full-index` tracked patch，以及每个 untracked regular file 的 mode、字节数、SHA-256 和完整 base64 字节。untracked 文件使用真正的 bounded read，单文件或累计预算不足时会在继续读取前后 fail closed；symlink、special file、超限或路径碰撞同样失败。工件 no-clobber 安装后还会再做一次绑定、diff 与工件重算；`REVIEW_READY.reviewSnapshotSha256` 就是该冻结工件的内容哈希。无业务 diff 为 `NO_DELTA`；首次 acceptance 失败进入 `REPAIR_AUTHORIZED`，第二次失败进入 `FAILED`。checks 期间任何 HEAD、输入、scope 或内容变化直接 `FAILED`，不授予 repair。

`review-reject` 只接受 `REVIEW_READY`，且只接受 `--root`，不接收 reason 或自由文本。拒绝对象是已冻结 acceptance artifact，而不是命令运行时的 live diff；操作在 controller lock 内严格读取 active、receipt chain 和 content-addressed artifact，但不会重新绑定 live HEAD/TaskSpec、审计 diff 或运行 check。attempt 仍有余量且 receipt 时间未超过 deadline 时进入 `REPAIR_AUTHORIZED(review-rejected)`；否则进入 `FAILED(verification-attempts-exhausted|budget-exhausted)`。current review 三个绑定会清空，`rejectedReviewSnapshotSha256` 保留被拒哈希，reject receipt 继续绑定 verify receipt、冻结 changes 和 artifact。下一次 verify 仍先预留 attempt：若审计出的 candidate 与 rejected hash 相同，不运行 check，直接写 `rejected-snapshot-replayed`；不同 candidate 成功后才清除 rejected hash。status 和运行结果会公开该 hash。

review rejection 的 receipt 安装与 active replace 之间存在专用恢复合同：receipt 使用自己的 `at` 固定 deadline 决策；若安装后崩溃、active 仍是同一 `REVIEW_READY`，清理确认无进程持有的遗留锁后原样重跑。控制器会严格重读既有 receipt，并逐项核对 previous binding、target state、frozen changes 与 artifact；完全匹配才复用实际文件哈希并完成 active replace，否则 fail closed。`claim`、`verify`、`apply-patch` 和 terminal operation 各自也只恢复自己声明的 latch/receipt 窗口；不存在可把任意一般 transition 当成功的通用恢复器。

`status` 即使发现合法 active 的 HEAD/TaskSpec drift，也返回 `bindingOk=false` 与 `bindingErrorCode`，保证仍可观察。verify 因 `claimed-head-changed` / `task-input-changed` 进入 `FAILED` 后，允许唯一恢复路径 `park --reason task-input-changed`，无需当前 binding；其他 park 仍必须重新读取并核对 TaskSpec stopConditions。

`close` 只接受 `REVIEW_READY` 或 crash recovery 的 `CLOSE_PENDING`。第一次 close 先原子写入不新增 receipt 的 `CLOSE_PENDING`；若 terminal receipt 尚不存在，会把当前 live diff 与冻结 acceptance artifact 做最后一次比对，不一致写 `FAILED(close-snapshot-changed)`，绝不归档。比对通过后，terminal receipt/archive 只封闭已冻结工件，终态明确叫 `CLOSED_SNAPSHOT`，并声明 `closureScope=frozen-acceptance-artifact`、`liveWorktreeFrozen=false`。因此外部 writer 在最后一次 live 比对后继续写入时，close 仍可能成功，但成功对象始终是旧的 acceptance artifact；它不声称返回时 live worktree 仍被验证或被冻结，也不表示 reviewer 接受、merge、上线或 external outcome 达成。`park` 用 claim 时持久化的 TaskSpec stop condition 收起非 acceptance 状态，即使之后 HEAD/TaskSpec 已 drift 也不会改用新输入扩权。

acceptance artifact、terminal receipt/archive 使用 strict identity 与 no-clobber 检查。若进程在 `CLOSE_PENDING`、receipt→archive 或 archive→active delete 之间崩溃：先确认没有 Autopilot 进程仍在运行，人工删除遗留的 `.autopilot/controller.lock/`，再原样重跑同一个 `close` / `park`；匹配 artifact 会复用，不匹配 artifact 会 fail closed，绝不覆盖。若 terminal receipt 已存在，恢复只验证冻结工件、acceptance receipt 链和 terminal 工件，不再用后来变化的 live worktree 否定已安装的封闭对象。

active、runtime receipt 和 archive 都做全字段 strict schema、generation、hash、HEAD、TaskSpec、check/change/claims 与 previous receipt 链校验。rejected hash 非空时还会从 content-addressed path 重读旧 artifact，并把 rejection/replay receipt 的 hash 与 frozen changes 交叉绑定。但这些仍是本地文件，不是签名或防篡改账本。能写工作区的人也能篡改 `.autopilot/`；关键交付仍需独立 reviewer 和 Git/远端 receipt。

`SDW-AUTO-001` 已提升为 `READY` 并绑定 formal patch artifact（一次 apply、一次 verify）。这是一次性历史任务：formal smoke 只在未包含该 patch 的干净旧产品基线上证明 D2；一旦 patch 被提交吸收，它对新的当前 HEAD 就是 stale 输入，不能再次 apply，也不能把旧 smoke 外推为当前仓仍可执行。评估当前仓接入时必须使用新的 committed intent 及其独立 receipt/lineage，不能复用这条历史任务或 fixture 证据。

## Project Development Autopilot transaction

`scripts/autopilot-transaction.mjs` 是 source-owned 的单任务编排入口。它只接受一个 committed、clean 的 `DRAFT codex-patch-intent-v1`，只调用一次现有 Codex producer，并继续复用现有 `advance`、v2 `review-record`、`close`、`export-closed` 和 offline verifier。它不是 scheduler、队列、manual worker、external worker 或重试器，也不接受 model、command、prompt、URL、shell、env、commit、push、PR 或 release 参数。

最小命令面：

```sh
node scripts/autopilot-transaction.mjs start SDW-AUTO-002 --root <target-root>
node scripts/autopilot-transaction.mjs status --root <target-root>
node scripts/autopilot-transaction.mjs decide --root <target-root> --input <outside-target-decision.json>
node scripts/autopilot-transaction.mjs resume --root <target-root> --evidence-output <outside-target-bundle-v3.json>
node scripts/autopilot-transaction.mjs verify-export SDW-AUTO-002 --input <bundle-v3.json>
```

stdout 只返回 transaction ID、状态、digest、run ID、停点和明确的 false claims；不返回 patch、完整 TaskSpec、原始 prompt、Codex JSONL/stderr、凭证或绝对路径。完整候选被 mode `0600` 保存在 ignored `.autopilot/transactions/<transaction-id>/candidate/`。候选、decision、event 和 v3 bundle 使用同目录临时文件加 hard-link no-clobber 安装；每一层 runtime directory 和每次 internal read 都重新核对 canonical path、ordinary type、containment 与 directory identity，文件读取使用 bigint `dev/ino/size/mtimeNs/ctimeNs` 前后快照。`active.json` 使用同目录临时文件原子替换，它只是可恢复控制 latch，不是 append-only evidence。

这些检查封闭正常运行、预先存在的 symlink/collision，以及在 producer 阻塞期间已经完成的 candidate parent 替换。纯 Node path API 没有 `openat/renameat` 或 directory capability，因此不声称能在任意恶意并发 parent rename 的每个纳秒窗口保证“绝不在旧 parent 写入临时文件”；检测到 parent identity 变化会 fail closed。需要对该更强威胁模型做系统级保证时，operator 必须把 target/runtime 放在禁止其他 writer 并发重命名的隔离环境中。

transaction lock 是一个含 strict `pid + nonce` owner 的 canonical directory。owner PID 存活时绝不偷锁；PID 明确不存在时，恢复者先安装绑定旧 nonce 的 no-clobber tombstone，再原子移走旧 lock 并创建新 owner。原 operation 被 SIGKILL 后可以继续 resume。恢复者自身在此窗口再次崩溃时 tombstone 保持 fail closed，不会自动猜测或抢占。

状态机固定为：

1. `STARTING → PRODUCING`：先持久化 latch，再调用 producer。若进程在 producer 可能已经 spawn 后崩溃，重跑绝不再次调用模型。只有四个候选文件和 manifest 已完整安装且能从 committed source intent 重建全部 binding 时才恢复到 `CANDIDATE_REVIEW_REQUIRED`；否则进入终态 `PRODUCER_OUTCOME_UNKNOWN`，需要人工审计或显式开始新的 transaction。
2. `CANDIDATE_REVIEW_REQUIRED`：等待 target 外部的 canonical decision。decision 只能包含 `schemaVersion / transactionId / candidateSnapshotSha256 / disposition / reasonCodes`。`proceed-to-task-install` 必须是空 reason；`reject-candidate` 必须是 1–8 个排序、唯一、bounded lowercase reason code。reject 进入 `CANDIDATE_REJECTED`，不会调用 producer 或自动 repair。
3. `TASK_INSTALL_COMMIT_REQUIRED`：transaction 不写、不安装、不 commit TaskSpec。operator 必须把冻结的 `ready-task.json` 原样安装成 source intent 的唯一直接后继 commit，整棵 commit tree 只能有该 TaskSpec 一个 `M`。
4. `FROZEN_REVIEW_REQUIRED`：`resume` 用冻结 patch 调用一次 bounded `advance`，或采用它的 crash-recovery receipt，直到现有 runtime 停在 `REVIEW_READY`。没有外部 v2 `proceed-to-close` review-record 时，后续 `resume` 原样停住，绝不 close。
5. `PRODUCT_COMMIT_REQUIRED`：review-record 已存在后，`resume` 先验证 `--evidence-output` 的 parent 是 target 外 canonical directory 且目标不存在，再调用现有 close，导出 v2，形成 v3 transaction evidence，no-clobber 写入指定输出并立刻 offline verify。若 close 已成功而 export/output 尚未完成，下一次 `resume` 用 run/archive closure 恢复，绝不二次 close。transaction 到此停止；产品 commit、push、PR、merge、release 和 external outcome 都不在权限内。

`CANDIDATE_REJECTED`、`PRODUCER_OUTCOME_UNKNOWN` 和 `PRODUCT_COMMIT_REQUIRED` 都是 terminal，`status.active=false`。`resume` 只观察或完成同一 terminal 的证据输出，不会重新 producer。只有 operator 再次显式执行 `start`，且 target 已重新成为 committed clean `DRAFT codex-patch-intent-v1`，才会把 `active.json` 指向新 transaction；旧 transaction 目录和 append-only 工件保留。

`active.json` 不是单独可信的权限位。每个 state 绑定固定 generation、字段 null/non-null 组合、decision disposition 和最后一个 event；读取 active 时会重读 event 并核对 path、file hash、transaction/task/generation、from/to state 与全部 binding hash。存在 decision 时还会重读 content-addressed decision，核对 canonical bytes、snapshot、disposition 和 reason codes。任何只改 `state` 字段或只伪造 active 的升级都会在调用 advance/close 前以 `transaction-state-invalid` 拒绝。

v3 是 v2 closed evidence 的兼容外层，不改变 v1/v2 字节或语义。纯 bytes verifier 先完整验证嵌入的 v2，再从其 Git blob preimages 独立 strict validate source/installed project 与 TaskSpec，重建 producer prompt/receipt、ready execution preparation、patch、candidate manifest、decision、transaction events、review controller-source manifest 和 run/archive 关联。candidate manifest 必须 exact fields 且逐字段等于由 terminal state 重建的值。controller source manifest 覆盖 transaction CLI/module 与它实际导入的 producer、executor、runtime、spec、shared loader、version 和 package source。`lineageControllerSourceManifestBound=true` 只说明冻结 source set 与谱系绑定；`controllerExecutionProven`、`controllerGitMembershipProven`、reviewer accepted/human/identity/authorization、external outcome、signed/attested/merged/pushed/released 仍固定为 false。删除 target/runtime 且清空 `PATH` 后，`verify-export` 仍只依赖 bundle bytes 与当前 Node 进程完成验证。

## Post-close Git delivery observation

`record-delivery` 是 close/transaction 之外的无状态只读观察器。operator 先在 Autopilot 外人工完成产品 commit 与 push，再显式提供 target、已导出的 v2/v3 closed evidence、既有 remote 名、短 branch 名和 target 外新输出。CLI 不接受 commit OID、URL、完整 ref、任意 Git 参数或 shell；产品 commit 固定取 clean target 的当前 `HEAD`，远端 ref 固定由源码拼成 `refs/heads/<branch>`。

```sh
node scripts/autopilot-transaction.mjs record-delivery SDW-AUTO-002 \
  --root <target-root> \
  --input <outside-target-v2-or-v3-evidence.json> \
  --remote origin \
  --branch codex/example-lineage \
  --output <outside-target-delivery-observation.json>

node scripts/autopilot-transaction.mjs verify-delivery SDW-AUTO-002 \
  --input <delivery-observation.json>
```

观察器先离线验证 source evidence；v1 closed evidence 明确不支持。随后要求当前产品 commit 只有一个 parent，且 parent 精确等于 closed evidence 的 claimed/installed HEAD。它用与 acceptance artifact 相同的固定 `--binary --full-index --no-ext-diff --no-textconv --no-renames` Git diff 重算产品变化，并逐字节匹配 final tracked patch。delivery v1 遇到 acceptance untracked file 会 fail closed，不把不完整 tracked diff 当成完整产品 commit。target 的 HEAD、完整 status 与 remote 配置在观察前后必须稳定。

唯一远端调用是有界、无 shell 的 `git ls-remote --refs --exit-code <remote> <exact-ref>`。remote 必须已存在，fetch/push URL 各恰一条且相同，不安全 transport 拒绝；输出必须只有 `<product-oid>\t<exact-ref>` 一行。bundle 不保存 raw URL、target 绝对路径或凭证，只保存 URL hash、固定进程结果和远端 ref/OID 观察。source evidence、commit object、remote stdout 与边界都嵌入 target 外 mode `0600`、hard-link no-clobber 的 self-contained bundle；`verify-delivery` 不读取 target、Git 或网络。

delivery v1 只有 `sourceEvidenceVerified`、`productCommitObjectBound`、`productCommitDirectSuccessorBound`、`productDiffMatchObservationRecorded` 和 `remoteRefMatchObservationRecorded` 为 true。commit tree object closure 尚未嵌入，因此 `productCommitTreeMembershipProven=false`；bundle 也不能证明 observer 字节真实执行、远端服务身份、可信观察时间、谁执行了 push、ref 之后仍未变化。`pushed`、`prCreated`、`merged`、`released`、`externalOutcomeAchieved`、`signed` 和 `attested` 始终为 false。这里记录的是一次可离线复核的 ref-match observation，不是 push receipt 或发布证明。
