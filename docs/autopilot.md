# Bounded Autopilot runtime

控制器只管理边界、固定本地 check 与证据状态。它不调用 Agent、不写产品代码，也没有 `repair` 命令：`claim` 预检并跑 baseline，外部 worker 在 `RUNNING` 或 `REPAIR_AUTHORIZED` 后改代码，`verify` 审计完整 Git diff 并跑 acceptance。

## 使用

```bash
node scripts/autopilot.mjs inspect SDW-AUTO-001 --root .
node scripts/autopilot.mjs preflight SDW-AUTO-001 --root . --output .autopilot/SDW-AUTO-001
node scripts/autopilot.mjs claim SDW-AUTO-001 --root .
node scripts/autopilot.mjs status SDW-AUTO-001 --root .
node scripts/autopilot.mjs verify SDW-AUTO-001 --root .
node scripts/autopilot.mjs close SDW-AUTO-001 --root .
node scripts/autopilot.mjs park SDW-AUTO-001 --root . --reason budget-exhausted
```

`inspect` 严格读取 `autopilot/project.json` 和 `autopilot/tasks/<id>.json`；`DRAFT` 可以 inspect。输出包含 canonical SHA-256、路径范围、固定 check ID、预算和权限，但不回显 objective、problem evidence 或 external outcome 等自由文本。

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

TaskSpec 只能引用 `project.json` 中的固定 check ID。项目配置和 TaskSpec 都没有 shell 字符串或 argv 字段。源码内无 shell 映射固定为：

- `syntax-check`：对 allowedPaths 中已存在的 `.js` / `.mjs` 文件逐一运行 `node --check`；
- `transform-cli-test`：`node --test tests/transform-cli.test.mjs`；
- `node-test`：`node --test`；
- `project-check`：`node scripts/check.mjs`。

所有子进程固定 `cwd=root`、`shell=false`，并有源码保护的 per-check timeout 上限、进程 output 上限和 fixed-check execution deadline。上限固定为：`syntax-check` 15 秒、`transform-cli-test` 60 秒、`node-test` 180 秒、`project-check` 300 秒；TaskSpec/JSON 只能选择固定 check ID，不能提供 timeout 或 argv。每次 spawn 前都重新计算 fixed checks 的剩余总预算，实际 timeout 使用 `min(per-check 上限, 剩余 absolute deadline)`，所以总预算始终优先，耗尽就停止后续 check；测试代码的 `override.timeoutMs` 只会进一步收紧所有 check，不会放宽源码上限。receipt 只保存 check ID、便携 argv label、退出/信号/超时/耗时、process-level `outputLimitExceeded`，以及 stdout/stderr 各自的 `capturedBytes` 和 captured-prefix SHA-256，不保存原始输出。`outputLimitExceeded` 只说明至少一个进程输出流触发总捕获上限，不给单个 stream 编造完整性结论；这些 SHA-256 只绑定已捕获前缀，不代表完整输出。deadline 不包住本地 Git/fs 状态收口，后验 diff、HEAD 和 receipt 操作不是硬 wall-clock timeout。`authority.network=false` 只表示 TaskSpec 未授权网络；当前控制器没有网络沙箱，不能把它写成子进程绝对无法联网。

allowed path 的 claim 预检覆盖路径本身、通用子路径与已存在祖先，并拒绝 allowed scope 内任何已存在的 ignored 文件。verify 会再次扫描该 scope，因此 claim 后新建的 ignored 文件也不能绕过 diff、文件预算或 receipt。随后控制器合并 HEAD 的 staged/unstaged/delete/mode 变化与未跟踪文件，关闭 rename detection 以同时审计旧/新路径，再用 porcelain 拒绝 conflict、submodule 或无法分类的状态。每个路径依次经过 protected、forbidden、allowed subtree、NFC/case-fold、realpath/symlink 和 changed-file budget 检查；symlink 解析后的目标还要重新通过 allowed/forbidden/protected 策略。receipt 不授予未来写入权限。

## 运行状态与收口

`.autopilot/active.json` 是全仓唯一 WIP。mutating operation 持有原子目录锁 `.autopilot/controller.lock/`；遗留锁不会按 PID 或时间自动抢占。claim 在 baseline 前先保存 `CLAIMING`，baseline 后重新检查 clean tree、HEAD 与静态输入，只有 check 和后验检查都通过才进入 `RUNNING`。verify 先原子预留 attempt、保存 `VERIFYING`，acceptance 前后都重新绑定 HEAD/TaskSpec 并审计 diff。acceptance 成功会生成不超过 4 MiB 的 content-addressed `.autopilot/acceptance/<sha256>.json`：它绑定 run/task/project/HEAD、canonical changes、`--binary --full-index` tracked patch，以及每个 untracked regular file 的 mode、字节数、SHA-256 和完整 base64 字节。untracked 文件使用真正的 bounded read，单文件或累计预算不足时会在继续读取前后 fail closed；symlink、special file、超限或路径碰撞同样失败。工件 no-clobber 安装后还会再做一次绑定、diff 与工件重算；`REVIEW_READY.reviewSnapshotSha256` 就是该冻结工件的内容哈希。无业务 diff 为 `NO_DELTA`；首次 acceptance 失败进入 `REPAIR_AUTHORIZED`，第二次失败进入 `FAILED`。checks 期间任何 HEAD、输入、scope 或内容变化直接 `FAILED`，不授予 repair。

`status` 即使发现合法 active 的 HEAD/TaskSpec drift，也返回 `bindingOk=false` 与 `bindingErrorCode`，保证仍可观察。verify 因 `claimed-head-changed` / `task-input-changed` 进入 `FAILED` 后，允许唯一恢复路径 `park --reason task-input-changed`，无需当前 binding；其他 park 仍必须重新读取并核对 TaskSpec stopConditions。

`close` 只接受 `REVIEW_READY` 或 crash recovery 的 `CLOSE_PENDING`。第一次 close 先原子写入不新增 receipt 的 `CLOSE_PENDING`；若 terminal receipt 尚不存在，会把当前 live diff 与冻结 acceptance artifact 做最后一次比对，不一致写 `FAILED(close-snapshot-changed)`，绝不归档。比对通过后，terminal receipt/archive 只封闭已冻结工件，终态明确叫 `CLOSED_SNAPSHOT`，并声明 `closureScope=frozen-acceptance-artifact`、`liveWorktreeFrozen=false`。因此外部 writer 在最后一次 live 比对后继续写入时，close 仍可能成功，但成功对象始终是旧的 acceptance artifact；它不声称返回时 live worktree 仍被验证或被冻结，也不表示 reviewer 接受、merge、上线或 external outcome 达成。`park` 用 claim 时持久化的 TaskSpec stop condition 收起非 acceptance 状态，即使之后 HEAD/TaskSpec 已 drift 也不会改用新输入扩权。

acceptance artifact、terminal receipt/archive 使用 strict identity 与 no-clobber 检查。若进程在 `CLOSE_PENDING`、receipt→archive 或 archive→active delete 之间崩溃：先确认没有 Autopilot 进程仍在运行，人工删除遗留的 `.autopilot/controller.lock/`，再原样重跑同一个 `close` / `park`；匹配 artifact 会复用，不匹配 artifact 会 fail closed，绝不覆盖。若 terminal receipt 已存在，恢复只验证冻结工件、acceptance receipt 链和 terminal 工件，不再用后来变化的 live worktree 否定已安装的封闭对象。

active、runtime receipt 和 archive 都做全字段 strict schema、generation、hash、HEAD、TaskSpec、check/change/claims 与 previous receipt 链校验，但仍是本地文件，不是签名或防篡改账本。能写工作区的人也能篡改 `.autopilot/`；关键交付仍需独立 reviewer 和 Git/远端 receipt。

`SDW-AUTO-001` 是控制面示例 TaskSpec。生命周期与崩溃恢复只在临时 Git fixture 中验证；本地 fixture 不证明 reviewer 接受、merge、上线或 external outcome 达成。评估当前仓接入必须使用 committed TaskSpec 与该次运行自己的 receipt/lineage。
