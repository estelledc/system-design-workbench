# Architecture

## 1. 设计目标

System Design Workbench 1.0 解决两条共享证据原则的链路：

```text
多份源文档 -> Agent manifest -> 安全读取与确定性提取 -> 人类阅读包与 receipt

题目约束
  -> 机器可读架构模型
  -> 确定性分析
  -> 透明评分与故障问题
  -> 可版本化学习证据
```

“画出组件”不是终点。只有当输入数字、数据流、失败路径和权衡理由同时存在，工具才形成可复查的学习工件。

“生成一份 HTML”同样不是终点。只有当阅读包保留来源路径、摘要依据、哈希、遗漏边界和后续问题时，它才是可复查的转换工件。

## 2. 模块边界

```mermaid
flowchart TB
  subgraph Adapters["输入与展示适配器"]
    Browser["Browser app.js"]
    CLI["CLI sdw.mjs"]
    Files["transform.js\nroot + fs boundary"]
  end

  subgraph Core["纯 JavaScript 核心"]
    Catalog["catalog.js\n原创场景"]
    Model["model.js\nschema + validation"]
    Analyzer["analyzer.js\ngraph + heuristics"]
    Scoring["scoring.js\ntransparent rules"]
    Exporters["exporters.js\nderived artifacts"]
    Bundle["document-bundle.js\nmanifest + extraction"]
    Reading["reading-exporters.js\nMarkdown + HTML"]
  end

  subgraph BrowserOnly["浏览器基础设施"]
    Storage["storage.js\nlocalStorage"]
    Canvas["DOM + SVG canvas"]
  end

  Browser --> Model
  Browser --> Catalog
  Browser --> Analyzer
  Browser --> Scoring
  Browser --> Exporters
  Browser --> Storage
  Browser --> Canvas
  CLI --> Model
  CLI --> Catalog
  CLI --> Analyzer
  CLI --> Scoring
  CLI --> Exporters
  CLI --> Files
  Files --> Bundle
  Bundle --> Reading
```

核心模块不访问 DOM、网络、磁盘或本地存储，因此相同 JSON 在浏览器和 CLI 中得到相同分析结果。`document-bundle.js` 与 `reading-exporters.js` 同样保持纯函数；只有 `transform.js` 访问文件系统。

### 文档转换链路

1. CLI 读取有限 manifest，并用 `validateDocumentManifest` 去除未知字段、检查角色与规模。
2. `transform.js` 解析 root，对每个来源执行词法边界和 `realpath` 边界检查。
3. `document-bundle.js` 提取标题、摘要依据、章节摘录、阅读规模和来源哈希。
4. `reading-exporters.js` 从同一 bundle 生成 Markdown 与零依赖 HTML。
5. 输出先写临时文件再原子 rename；已有已知产物默认阻止覆盖。
6. receipt 固化所有输入/输出 SHA-256；不写机器绝对路径和墙上时钟。

## 3. 数据流

### 浏览器链路

1. `catalog.js` 提供场景和初稿。
2. `app.js` 接收用户操作，更新内存中的 design。
3. 每次语义修改调用 `analyzeDesign` 与 `scoreDesign`。
4. 更新后的 design 写入按场景隔离的 `localStorage`。
5. `exporters.js` 从同一 design 和分析结果生成 JSON、Mermaid 或 Markdown。

### CLI 链路

1. 读取 JSON 文件。
2. `validateDesign` 校验引用、去除未知字段并限制规模。
3. 优先解析与 `scenarioId` 一致的嵌入场景，否则选择内置场景；两者都不存在时 fail closed。
4. 执行分析、评分、定点故障推演或导出。
5. 非法输入返回非零退出码。

## 4. 图分析语义

当前版本只对从入口可达的有向无环部分做数值估算。

1. 客户端节点是显式入口；没有客户端时才使用入度为零的节点。
2. 使用 Kahn 算法得到稳定拓扑顺序；相同输入顺序无关。
3. 输入速率在多个入口间平均分配；`inputRps` 是内部数值字段，展示单位由场景声明。
4. 边按 `trafficPercent / 100` 转发上游流量。
5. 合流节点累加所有前驱流量。
6. 节点容量为“单副本容量 × 副本数”。
7. 延迟使用基础延迟与利用率压力倍数；超过容量时倍数封顶，但节点被标记为瓶颈。
8. `required=false` 的连线传播流量，但不传播关键延迟和可用性依赖。
9. 关键端点是 `critical=true` 且没有可达必需下游的节点；因此只有可选输出的关键节点仍可结束核心路径。
10. 端到端延迟取关键端点中的最大路径；没有关键端点时才回退到全部图汇点。
11. 单节点多副本可用性使用独立故障近似，串行路径相乘；关键端点取最小值。

这种模型的价值在于可解释和可重复，不在于高保真。任何会影响真实决策的结论都必须由压测和运行数据替代。

## 5. 评分架构

五个维度各 20 分，避免把任一单指标冒充整体质量：

| 维度 | 检查内容 | 有意不做的事 |
|---|---|---|
| 需求与估算 | 必需组件、需求澄清、容量估算 | 判断需求本身是否正确 |
| 拓扑完整性 | 入口、汇点、环、孤立节点 | 推断业务语义 |
| 容量与余量 | 瓶颈、20% 估算余量 | 宣称真实吞吐 |
| 延迟与可靠性 | 是否满足场景目标 | 模拟尾延迟和相关故障 |
| 成本与权衡证据 | 预算、至少两条权衡、深入与故障复盘 | 用组件数量奖励复杂度 |

评分结果包含 evidence 和 next actions。规则本身是公开源码，使用者可以质疑、修改或替换。

## 6. 故障推演

故障推演使用输入字符串的稳定哈希和线性同余随机数生成器：

- 候选节点按 ID 排序；相同设计与 seed 总是选中同一节点。
- CLI 可用 `--node` 指定包括 observability 在内的任一可达非客户端节点。
- 多副本节点减少一个副本；单副本节点容量和可用性降为零。
- 基线与退化方案使用同一分析器比较。
- 不修改源 design，因此推演可重复且不会污染保存状态。

这是一种问题生成器，不是混沌工程替代品。

## 7. 安全与数据边界

- 默认不发出网络请求，也不上传设计内容。
- 文档转换只读取显式 manifest 列出的 root 内 allowlist 文件，不遍历整个仓库。
- 文档路径拒绝绝对路径、`..`、反斜杠和越界 symlink。
- Agent/源文本进入 HTML 前统一按文本转义；浏览器筛选只读取 `textContent`。
- 导入 JSON 最多接受 200 节点、500 连线和 100 条权衡。
- 组件类型采用 allowlist；节点和连线引用必须存在。
- 导入过程只提取 schema 已知字段，不保留未知运行态字段。
- UI 输出文本使用 DOM `textContent` 或 HTML 转义；Mermaid 标签移除结构字符。
- 本地保存失败时工具仍可运行，并明确显示状态。

## 8. 扩展原则

只有出现真实消费者时再扩展：

- 通用场景：优先嵌入设计并通过严格校验；只有多个真实设计共同使用时才加入 `catalog.js`。
- 新组件：先定义可解释的容量、延迟、可靠性和成本默认值。
- 新分析器：保持纯函数，并保留旧版本 schema 的迁移策略。
- AI 反馈：作为可选适配器，不能替换本地规则或在未授权时上传设计。
- 图形库：只有当前 DOM/SVG 交互成为明确瓶颈时才引入。
