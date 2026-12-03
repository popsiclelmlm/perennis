# P3 混合检索验收

2026-11-28 在 Apple M4 Pro（12 核、48 GiB）、macOS、Node.js 22.22.3 上运行。每档使用同一份 SQLite Catalog 和 FTS5 索引对照 P2 与 P3。每组预热 12 条，再按 10 QPS 调度 120 条查询。100 万档混合检索实际达到 9.96 QPS。

| 对象 | 检索 | 标注 Recall@20 | ANN Recall@10 | 路由覆盖 | P50 | P95 | P99 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100,000 | P2 FTS5 | 33.33%（40/120） | — | — | 1.065 ms | 2.196 ms | 3.964 ms |
| 100,000 | P3 混合 | 100%（120/120） | 100%（1,200/1,200） | 100%（120/120） | 28.777 ms | 52.573 ms | 54.819 ms |
| 1,000,000 | P2 FTS5 | 33.33%（40/120） | — | — | 1.574 ms | 4.623 ms | 6.753 ms |
| 1,000,000 | P3 混合 | 100%（120/120） | 100%（1,200/1,200） | 100%（120/120） | 32.626 ms | 57.483 ms | 60.747 ms |

每档均包含 40 条原词查询、40 条别名查询和 40 条带误导领域线索的别名查询。每条查询预先标注一个目标。P2 命中全部原词查询，P3 命中三组全部目标。P3 首轮路由覆盖 80/120，独立目录回退覆盖其余 40 个目标分片。

精确 oracle 按同一 epoch 的 98 维余弦向量穷举全量语料，记录每条查询的精确 top-10，再与 ANN 的 top-10 比较。路由覆盖按标注对象的实际分片和端到端响应中的尝试列表计算。两档分别构建 24 个逻辑分片，向量索引用时 6.553 秒和 89.314 秒，含 Catalog、FTS5 和向量投影的 SQLite 文件分别约 159 MiB 和 1.57 GiB。

计时包含查询 embedding、路由、融合、回表及 Context Planner，排除 oracle 扫描、生成模型和索引构建。两档均有 0 次查询超时、0 次预算违规。所有 P3 查询均报告 ANN posting 和上下文 token 截断，保留 `partial` 状态。

在此语料上达到 §17.3 的 Recall@20 ≥ 90%、ANN Recall@10 ≥ 95%、路由覆盖 ≥ 97% 及 100 万对象 P95 ≤ 500 ms 门槛。合成适配器以确定性向量模拟别名和分片分布，100% 召回只适用于本基准。真实语义相关度、外部 embedding 网关尾延迟、存档正文及多机分片需另行测量。

## 故障与兼容性

- 并发构建期间活动 epoch 保持可用。覆盖维度变化、影子查询、在途旧 epoch、按提交点回放、原子比较交换、回滚、模型缺失后的 FTS5 兜底及 SQLite 备份读取。
- 注入分片超时后，查询取消迟到工作，在原查询预算内用跨域分片找回目标。回退轮数用尽时仍返回 FTS5 候选。
- 图用例覆盖双时间边过滤、反证提示、节点上限、实时撤销后禁止历史读取及压实。HTTP 适配器用例覆盖结果排序、模型和向量校验与取消。另用本地模拟 HTTP 端点验证 CLI 构建、影子查询、切换和生效查询。
- `pnpm check` 通过，包含 64 项测试，其中 6 项为 P3。

## 复跑

```bash
pnpm perennis lab benchmark-hybrid --out .perennis/benchmarks/p3 --objects 100000 --queries 120
pnpm perennis lab benchmark-hybrid --out .perennis/benchmarks/p3 --objects 1000000 --queries 120
node --disable-warning=ExperimentalWarning --test tests/memory-p3.test.ts
pnpm check
```

基准命令生成包含逐条延迟、状态、分片与 oracle 对照的 JSON。种子为 8119。[基准代码](../../apps/lab/src/hybrid-benchmark.ts) · [P3 验收用例](../../tests/memory-p3.test.ts)
