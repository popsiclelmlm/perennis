# Perennis P2 检索基准

2026-11-28 在 Apple M4 Pro、12 逻辑核、48 GiB RAM 的 macOS 机器上运行，Node.js 为 22.22.3。数据写入磁盘 SQLite，加载全部版本、head、实体投影和 FTS5 索引后，以同一个 Runtime 检索入口执行。计时包括候选生成、RRF、规则重排和 Context Planner。

固定种子 8119。每档预热 16 次，再以 10 QPS 发出 120 次查询。负载包含 25% 精确 ID、25% 英文词项和 50% 中英混合词项，每次查询都有一个可预测的目标对象。上下文测试使用确定性的 UTF-8 字节计数。为验证真实模型的逐轮 token 协议，另运行了 AC-04 的 Pi transport、cassette 和 Mock 对照。[基准运行器](../../apps/lab/src/memory-benchmark.ts) · [验收测试](../../tests/memory-p2.test.ts)

| 对象数 | 建库与索引 | SQLite 大小 | P50 | P95 | P99 | Oracle Recall@20 | 超时 | 部分结果 | 预算违规 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100,000 | 2.058 s | 116,207,616 B | 0.885 ms | 2.455 ms | 5.615 ms | 120/120 | 0 | 0 | 0 |
| 1,000,000 | 24.456 s | 1,166,958,592 B | 2.476 ms | 8.963 ms | 10.316 ms | 120/120 | 0 | 0 | 0 |

两档实际请求速率均为 10 QPS，最高扫描 2 个候选，输出上下文的最高计数分别为 235 和 238。百万对象基准满足方案的热检索 P95 ≤ 500 ms 目标。该召回率只适用于上述合成 oracle。

另外分别在两档库上执行一次命中全部对象的高频词查询“内存泄漏”。10 万对象耗时 91 ms，100 万对象耗时 132 ms。两次均在 2,000 个候选处停止，返回 13 条，显式报告 `candidate_limit` 和 `context_token_limit`。实体 `entity-42` 的单次探针分别用时 2 ms 和 20 ms。

```bash
pnpm perennis lab benchmark-memory --out .perennis/benchmarks/p2 --objects 100000
pnpm perennis lab benchmark-memory --out .perennis/benchmarks/p2 --objects 1000000
node --disable-warning=ExperimentalWarning --test --test-name-pattern='AC-03|AC-04|AC-06' tests/memory-p2.test.ts
```

首次运行发现 SQLite 将批次起点按浮点数绑定，导致生成的 ID 和 oracle 不匹配。已固定为整数并增加建库校验。表中仅采用修正后的运行结果。
