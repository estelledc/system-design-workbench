# Agent document transformation contract

## 1. 产品边界

`sdw plan` 只读检查转换输入和一个目标位置；`sdw transform` 把 Agent 选择的多份文本资料
转换成可核对的人类阅读包。它们不调用模型，
不自行判断事实真伪，也不把首段提取冒充语义总结。

职责固定为：

```text
Agent 选择来源、角色、摘要和要点
  -> document manifest
  -> 路径与规模安全门
  -> 确定性标题 / 首段 / 章节提取
  -> bundle.json + report.md + report.html + receipt.json
```

Agent 提供的 `summary`、`highlights` 和顶层 `conclusions` 属于显式语义输入；缺少
`summary` 时，工具仅使用源文档首段，并标记为 `source-extract`。

## 2. 调用

```bash
node bin/sdw.mjs schema plan
node bin/sdw.mjs schema transform
node bin/sdw.mjs plan manifest.json \
  --root /path/to/document-root \
  --output /path/to/output
node bin/sdw.mjs transform manifest.json \
  --root /path/to/document-root \
  --output /path/to/output
```

输出目录已有任何已知派生文件时默认失败。只有 Agent 明确传 `--force` 才会覆盖
`bundle.json`、`report.md`、`report.html` 和 `receipt.json`；其他文件不会删除。

标准输出始终只有一个 `system-design-workbench.transform-result.v1` JSON 对象。
成功和失败都可以被 Agent 直接解析，不需要匹配人类日志。

`plan` 复用 `transform` 的完整 manifest、root、来源路径、UTF-8 和规模验证，再使用 writer
共用的 destination inspector 检查目标。它不会调用 writer，不会创建目录或任何 output / receipt。
成功与失败分别使用同一个 `system-design-workbench.plan-result.v1` envelope；失败 code 固定为
`plan-failed`。成功结果包含输入验证状态、单目标观察范围、来源哈希与字节数、四个计划产物、
碰撞以及 `wouldOverwrite`，且 `writesPerformed` 和 `receiptWritten` 始终为 `false`。
`sdw schema plan` 输出成功结果的 JSON Schema：`sources` 至少一项，来源 ID 严格匹配
`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$`，`stats.readingMinutes` 至少为 1，且
`plannedOutputs` 是与 writer 共用常量派生的精确四项 tuple。绝对输出为文件系统根时，
`outputDirectory` 合法地为 `""`；这仍是只读 plan，不表示写入或 receipt 已发生。

目标检查基于词法节点的 `lstat`：现存目录及指向现存目录的 symlink 可用；普通文件、dangling
symlink、不可访问节点，以及缺失 leaf 之上的 dangling symlink 或非目录祖先均失败。真正缺失的
目标可以通过 plan，但不会被创建。四个已知 child 中的普通文件、目录或 dangling symlink 都算
碰撞。默认 plan 和 transform 都阻断碰撞；`plan --force` 只报告 `collisions` 和
`wouldOverwrite`，不改动任何字节；`transform --force` 才会尝试替换已知文件或 child symlink。
目录形式的已知 child 无法按同一写入规则覆盖，因此 plan 与 transform 即使带 `--force` 也失败。
输出根本身若是 dangling symlink，即使 `--force` 也失败。

`plan` 是无锁的 `single-destination-observation`：它不是 reservation，也不冻结目录。plan 成功
不保证稍后的 transform 成功；两者之间或 transform 写入期间发生的 TOCTOU 变化、新出现的目录
child collision、权限和 I/O 故障仍会让 transform 失败。`--force` 也不放宽这些目标根与运行时
安全约束。

## 3. Manifest

```json
{
  "schemaVersion": 1,
  "title": "架构资料阅读包",
  "description": "这批资料解决什么问题",
  "audience": "阅读者",
  "conclusions": ["由 Agent 提供并需回源核对的结论"],
  "questions": ["后续提问"],
  "documents": [
    {
      "id": "architecture",
      "path": "docs/architecture.md",
      "role": "architecture",
      "detail": "sections",
      "summary": "Agent 提供的语义摘要",
      "highlights": ["关键点"]
    }
  ]
}
```

角色固定为：`overview`、`architecture`、`evidence`、`risks`、`questions`、
`reference`。细节级别固定为：

- `summary`：只生成文档摘要与章节导航；
- `sections`：为最多 20 个章节生成有限摘录；
- `expanded`：放宽单章节摘录长度，但仍不复制无限正文。

## 4. 安全门

- 最多 200 份文档；manifest 不超过 512 KiB；单文件不超过 2 MiB；总计不超过 25 MiB。
- manifest 和源文档必须是合法 UTF-8 文本；receipt 对原始 UTF-8 字节计算 SHA-256。
- manifest 和源文档通过同一个有界 FileHandle 读取；读取期间文件身份、类型、大小或时间戳发生变化时失败，不返回混合快照。
- 只接受 `.md`、`.mdx`、`.txt`、`.json`、`.yaml`、`.yml`。
- 文档路径必须是 POSIX 相对路径；拒绝绝对路径、`..`、反斜杠和 NUL。
- 对每个文件执行 `realpath`，拒绝越过 root 的 symlink。
- HTML 中所有 Agent 和源文档文本都按文本转义；运行时筛选只读取 `textContent`；筛选状态通过 ARIA 暴露给辅助技术。
- receipt 保存每个来源及输出的 SHA-256 和字节数，不保存机器绝对路径。

## 5. 四个产物

| 文件 | 消费者 | 作用 |
|---|---|---|
| `bundle.json` | Agent / 自动化 | 规范化文档、摘录、来源和统计 |
| `report.md` | 人与现有 Markdown 系统 | 可审查、可继续渲染的阅读源 |
| `report.html` | 人 | 零依赖搜索、角色筛选、折叠章节与打印 |
| `receipt.json` | Agent / CI | 输入输出哈希、规模和成功收据 |

## 6. 证据边界

- 转换成功证明路径、schema、读取和派生过程通过；不证明源文档事实正确。
- `manifest` 摘要证明 Agent 写入了该判断；不证明判断被 reviewer 接受。
- `source-extract` 只证明文本来自源文档；不证明它是完整或最重要的内容。
- HTML 可打开不证明阅读者理解；掌握仍需预测、操作、观察与解释。
