# Research-to-design map

## 1. 研究结论

系统设计开源生态的主要问题不是材料不足，而是学习闭环断裂：索引擅长发现主题，教材擅长解释概念，案例擅长展示答案，代码仓擅长验证局部机制，模拟器擅长交互，但很少有项目同时保存“约束、数字、架构、故障和权衡证据”。

System Design Workbench 因此没有复制某个参考仓库，而是把互补优点重组为一条原创、可验证的最小链路。

## 2. 吸收矩阵

| 参考类型 / 项目 | 可迁移优点 | 本项目落点 | 没有照搬的部分 |
|---|---|---|---|
| System Design Academy、Awesome 系列 | Router-first 主题地图 | 研究导航与来源追踪，不塞进运行时 | 不复制第三方文章，不把链接数当掌握度 |
| System Design Primer、SDFC、System Design Questions | 需求 → 估算 → 高层设计 → 深入 → follow-up | 六阶段 checklist、场景目标和思考题 | 不提供可背诵的标准答案 |
| Grokking System Design | Pattern → 适用条件 → 练习与路线 | 场景必需能力、权衡日志、下一步动作 | 不复制课程文本；只使用 CC BY 内容的结构启发 |
| System Design Patterns、Awesome Scalability | 模式必须带前提、代价和失败边界 | “选择—备选—理由”三元权衡记录 | 不把模式名称做成得分 checklist |
| Systems、Domain-Driven Hexagon | 入口 → 核心状态 → 副作用 → 可见结果；模块边界清楚 | 核心纯函数与浏览器/CLI 适配器分离 | 不引入与当前规模不匹配的 CQRS、微服务或数据库 |
| Systemizer | 图模型、交互控制、序列化、历史分离 | nodes/edges schema、画布、撤销重做、JSON 源真相 | 不复制 GPL 代码，不实现多人编辑 |
| System Design Simulator | 可达子图、流量模拟、规则评分、导入校验 | 拓扑传播、五维透明评分、allowlist 导入 | 独立重新定义规则；不声称模拟结果是 benchmark |
| Interactive System Design Patterns | 虚拟时间、种子随机、故障注入、可重复评估 | 稳定 seed 的故障推演和纯函数分析 | 上游无许可证，未复制实现；当前不实现事件调度器和 SSE |
| 10xArch | 挑战、方案历史、反馈和版本化工件 | 原创场景、历史、证据报告 | 不采用限制性许可证代码；不做账户、支付、积分或黑盒 AI 评分 |
| D2、Mermaid、Patterns | 文本源真相 → 确定性图表派生物 | JSON 源真相与 Mermaid 导出 | 不实现图表编译器或布局引擎 |
| xyflow | 框架无关图核心与 UI 适配器分离、可访问性交互 | 核心模块独立于 DOM，画布使用语义按钮和键盘操作 | 当前规模下不引入 React/Svelte 或图形依赖 |
| Engineering Handbook、Developer Roadmap、freeCodeCamp | 机器可读内容、构建门、前置关系和练习 | schema、CLI、Node tests、CI、下一步动作 | 构建通过不等于知识正确或已掌握 |
| AI、ML、Mobile、Front-end 专项仓库 | 不同工作负载有不同约束 | AI 网关场景；组件目录预留客户端/边缘/模型语义 | 不用后端通用答案覆盖专项约束 |

## 3. 十个实现型补充项目的源码观察

### design-gurus/grokking-system-design

- 内容按 patterns、questions、roadmaps、deep-dives、companies 和 cheat-sheets 拆分。
- 优点是模板化的前置知识、适用条件、权衡和练习路线。
- 它是内容系统，不是运行时或评分引擎。
- 许可证为 CC BY 4.0；本项目只吸收结构思想，未改编正文。

### teivah/designdeck

- 固定研究提交只有 README、许可证等四个文件，没有可审计的卡片数据或应用实现。
- 它提供“可检索卡片”这一产品形态信号，但不足以证明具体架构。
- 许可证为 CC BY-NC-ND 4.0，因此不改编内容。

### ftvision/system-design-skill

- 以 mock、learn、generate、postmortem 四种 Agent 模式组织任务。
- 使用 runs、weaknesses、level 等持久状态形成连续练习，并把评分拆成多个维度。
- 同一源码同步到多种 Agent 打包目录，体现“核心内容与宿主适配器分离”。
- 固定提交未发现许可证；本项目采用 clean-room 重新实现，不复制提示词或源码。

### vijaygupta18/system-design-simulator

- React/xyflow 画布与 Zustand 状态分离，模拟器和评分规则位于独立模块。
- 评分只考虑入口可达子图，避免孤立组件刷分；导入器校验节点和连线引用。
- 流量分析使用拓扑顺序，状态变化后清除过期模拟结果。
- 固定提交没有测试脚本，因此 README 中的能力描述不能替代运行证据。

### uid4oe/system-design-patterns

- npm workspace 分为 core、server、frontend 和 patterns。
- core 使用虚拟时钟、种子随机数、节点生命周期和失败注入；服务端用 SSE 推送指标。
- 这是“确定性实验”比“随机动画”更适合教学的有力例子。
- 固定提交未发现许可证；本项目只重新实现可重复性原则。

### AhmadMHawwash/10xarch

- 完整平台包含 ReactFlow 画布、挑战、方案保存、版本历史、AI 反馈、鉴权、数据库和支付。
- 优点是把设计、反馈和版本放入持续学习流程。
- 代价是重型部署、外部 API、账户和付费状态显著增加运维边界。
- 使用带 BDS 模块的 Hippocratic License 3.0，不按宽松 OSS 代码处理。

### ather-techie/ai-system-design-interview

- 内容按 LLM 基础、系统组件、案例与模拟面试组织。
- 强项是决策优先：网关、路由、缓存、流式输出、成本、多租户、可靠性与可观测性都用追问暴露取舍。
- 它没有运行时；本项目将其中的“专项约束意识”转化为原创 AI 网关场景。

### terrastruct/d2

- 编译链把 parser、AST/IR、graph、layout/router、export 和 renderer 分开。
- 文件系统、布局和字体通过选项/解析器注入，图支持 layers、scenarios 和 steps。
- 最重要的迁移原则是源真相、编译阶段和渲染器分离，而不是复制 D2 语法或 Go 实现。

### mermaid-js/mermaid

- 图类型通过 detector/loader/parser/database/renderer 协作，宿主使用 initialize、parse 和 render。
- 文本语法便于嵌入 Markdown，但安全配置和标签清理是宿主责任。
- 本项目只输出 Mermaid 文本，不把 Mermaid 作为运行时依赖。

### xyflow/xyflow

- `@xyflow/system` 承载图几何、节点内部状态、连接和视口，React/Svelte 包是框架适配器。
- React 层负责把用户节点映射到内部 lookup、处理 resize/连接变化和键盘可访问性。
- 本项目采用同一边界思想，但当前 DOM/SVG 规模不需要引入框架。

## 4. 刻意放弃的“优点”

并非参考项目中的所有能力都适合当前工具：

- 大型链接目录会让运行时变成另一个过期收藏夹，所以只保留研究文档链接。
- 完整云模拟听起来更强，但没有真实拓扑、工作负载和校准数据时容易制造虚假精度。
- LLM 评分可以提供语言反馈，却不应成为不可解释的唯一裁判。
- 账户、支付和排行榜能提升产品化程度，但不会改善当前学习证据链。
- ReactFlow 等成熟画布库能力很强，但对当前 200 节点上限和单人离线场景不是必要依赖。
- 多人协作、云同步和生产部署会引入隐私、鉴权、迁移和运营责任，超出本轮验收。

## 5. 许可证边界

| 项目 | 信号 | 本项目处理 |
|---|---|---|
| system-design-academy、system-design-101、designdeck | CC BY-NC-ND | 只做事实性研究与链接，不改编内容 |
| grokking-system-design | CC BY 4.0 | 可归属改编，但当前只吸收结构思想 |
| system-design-skill、interactive-system-design-patterns | 未发现许可证 | 不复制源码、提示词或素材 |
| 10xarch | Hippocratic License 3.0 + BDS | 视为限制性来源，只研究产品/架构 |
| Systemizer | GPL-3.0 | 不复制代码；只做独立架构归纳 |
| D2 | MPL-2.0 | 不复制实现；未来若复用文件需履行文件级义务 |
| system-design-simulator、ai-system-design-interview、Mermaid、xyflow | MIT | 可依法复用，但当前仍优先独立最小实现 |

## 6. 后续验证问题

1. 当前线性容量模型在哪些场景会最先误导学习者？
2. 环、重试和队列积压应该用事件模拟还是专用分析器表达？
3. 评分应如何随着场景变化而版本化，避免修改规则后历史分数失真？
4. 怎样记录“用户预测 → 实验观察 → 解释”，而不只记录最终答案？
5. AI 反馈接入后，如何保证不上传敏感架构，并区分规则证据与模型意见？
6. 何时引入 xyflow/D2/Mermaid 运行时的收益会超过依赖、包体和安全成本？
