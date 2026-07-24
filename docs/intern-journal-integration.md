# Reusing the workbench from intern-journal

## 1. 边界

`system-design-workbench` 是独立 Git 仓库。`intern-journal` 不跟踪其源码，只登记恢复卡、转换 manifest、研究结论和明确选择的学习证据。

这种边界避免三个问题：

- 工具提交和实习日志提交互相污染；
- 父仓误把第三方研究 clone 或工具依赖纳入历史；
- 工具必须依赖某个私有目录结构才能运行。

## 2. 本地路径

在当前工作区，默认位于：

```text
explorations/own/system-design-workbench/
```

父仓 `.gitignore` 显式排除该目录，恢复信息由 `explorations/_meta/system-design-workbench.md` 保存。

## 3. 图形工作流

```bash
cd explorations/own/system-design-workbench
npm run dev
```

完成练习后：

1. 下载 JSON，作为可继续编辑和版本化的源真相。
2. 下载 Markdown，作为阅读、mentor review 或后续提问的证据报告。
3. 只有材料形成真实学习证据时，才选择合适的 `intern-journal` 工件位置；不要把每次临时拖动画布都写入日志。

## 4. CLI 工作流

从 `intern-journal` 根目录调用独立工具：

```bash
node explorations/own/system-design-workbench/bin/sdw.mjs validate path/to/design.json
node explorations/own/system-design-workbench/bin/sdw.mjs score path/to/design.json
node explorations/own/system-design-workbench/bin/sdw.mjs report path/to/design.json
node explorations/own/system-design-workbench/bin/sdw.mjs incident path/to/design.json --node component-id
```

建议把 CLI 当作三种门：

- schema 门：`validate` 证明文件可被当前版本解释。
- 规则门：`score` 暴露缺少的结构或学习证据。
- 阅读门：`report` 生成便于复盘和提问的 Markdown。

这些门都不替代真实运行、压测和业务验收。

当前父仓提供稳定入口：

```bash
make sdw-check
make sdw-score DESIGN=path/to/design.json
make sdw-incident DESIGN=path/to/design.json NODE=component-id
make sdw-journal
make sdw-journal-incident NODE=derivation-worker
make sdw-transform MANIFEST=path/to/manifest.json OUTPUT=.tmp/sdw-reading
make sdw-journal-reading
```

`intern-journal-v1.json` 使用嵌入自定义场景，并把派生阅读视图、非阻断 backlog 标为可降级路径；验证收据仍是关键路径且可以被定点故障。

`sdw-journal-reading` 使用父仓跟踪的有限 manifest，从 `AGENTS.md`、维护手册、render skill、研究 dogfood 和动态接班摘要生成四文件阅读包。产物默认写入 `.tmp/`，不进入父仓 Git 历史。

转换器只负责确定性组织和展示；Agent 必须明确选择材料、角色和语义摘要，用户仍需回到 source path 与 SHA-256 核对。

## 5. 建议工件路由

| 结果 | intern-journal 中的处理 |
|---|---|
| 临时拖拽、试错 | 只留在浏览器本地，不入父仓 |
| 可继续编辑的方案 | 在当前 exploration 的 evidence/designs 目录保存 JSON |
| 可重复的多文档阅读路线 | 保存 document manifest；生成的阅读包放 `.tmp/` 或明确的派生目录 |
| 一次完整练习与自我解释 | 按现有 lesson 或 exploration 契约保存 Markdown |
| 可复用概念结论 | 查重后进入 learnings；不要复制第三方正文 |
| 工具缺陷或模型误导 | 在 workbench 独立仓库提 issue/commit |

## 6. 自动化接口

CLI 的 `score` 输出稳定 JSON，可被脚本读取：

```json
{
  "score": 82,
  "max": 100,
  "latencyMs": 71.3,
  "availability": 0.9989,
  "bottlenecks": [],
  "nextActions": []
}
```

不要把具体分数写成长期掌握度。更稳定的学习证据是：

- schema 合法；
- 学习者在修改前做出预测；
- 故障推演或真实实验产生观察；
- 学习者能解释差异和权衡；
- 证据链接到固定工具版本和设计文件。

## 7. 恢复与更新

新机器只在需要时 clone，不纳入父仓默认恢复：

```bash
git clone git@github.com:estelledc/system-design-workbench.git \
  explorations/own/system-design-workbench
```

更新前分别检查父仓和工具仓工作树。不要从父仓运行宽泛暂存，也不要把工具目录作为普通子目录提交。
