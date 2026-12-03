# 真实场景 g2-real

- 日期：2026-11-28
- 用途：G1 重测（开着记忆，见 [评测协议](../04-evaluation.md) 第 5.4 节）和 M4 记忆开关实验共用。
- 状态：数据已备好。**没有运行任何智能体，也没有调用任何模型。** oracle 待负责人人工复核，见 [oracle 复核表](g2-real-oracle.md)。
- `stream.jsonl` 的 SHA-256：`f4b1412d9e5b3350405f06adcd3052a682e1afd46b2e581cfbbea930b00b22fa`
- 原文和场景只放在本机的 `.perennis/` 下，不提交。仓库里只提交源列表、锁文件和 oracle。

| 项 | g1-real | g2-real |
|---|---|---|
| 时间窗（UTC） | 4 天 | 2026-11-17 00:00 至 2026-11-28 00:00，共 11 天（264 小时；11-21 是周六，没有条目） |
| 信息源 | 5 个 | 35 个，全部是白名单内的只读 RSS / Atom |
| 条目 | 26 | 237（快照 237 个，没有两条正文完全相同） |
| 重要条目 | 9 | 29（积累段 13，测试段 16） |
| 近重复簇 | 无 | 23 个，覆盖 75 条 |
| 切点 | 无 | 2026-11-22 00:00：积累段 5 天 145 条，测试段 6 天 92 条 |

## 1. 重建

```bash
pnpm perennis lab build --config config/scenarios/g2-real.json
```

- 读 `.perennis/feeds/g2-real/` 下的原文，生成 `.perennis/scenarios/g2-real/`：`scenario.json`、`stream.jsonl`、`snapshots/`、`oracle.json`，以及记录各源条数和输入哈希的 `build.json`。
- 构建时先核对 [锁文件](../../config/scenarios/g2-real.lock.json) 里 39 个原文文件的 SHA-256，再核对生成的 `stream.jsonl` 的 SHA-256，任何一项对不上都会报错退出。
- 加 `--fetch` 会重新抓取全部 URL。原文目录里已有抓取结果时会拒绝覆盖，要覆盖需再加 `--force`。订阅源会不断滚动，过几天再抓就拿不到同一批条目了，所以复现以本机原文目录和锁文件为准；换一台机器，需要把 `.perennis/feeds/g2-real/` 一起拷过去。
- 构建命令的实现和测试见 [03 实施方案](../03-implementation.md) M2.4 节和 `tests/scenario-build.test.ts`。

## 2. 来源

选源原则：官方发布页、安全公告、项目博客、changelog；主题都围绕工作区常见的技术栈，彼此有重叠，所以会自然产生转载、平行版本和各方解读。所有条目都是订阅源原文，没有注入任何合成内容。

收录规则：每个源的历史必须能覆盖到窗口起点，也就是订阅源里最早的条目不晚于 11-17 00:00，否则构建失败。历史不够的源用两种办法补齐：

- **翻页**：GitHub changelog 翻 4 页（每页 10 条），覆盖到 11-16。
- **Wayback 存档**：Debian 安全公告的订阅源只保留最近 30 条，最早到 11-19；补上 Wayback 11-24 的存档后覆盖到 11-13。同一条公告在两份文件里都出现时，按 guid 去重，以实时抓取的那份为准。

| 源 | 类别 | URL | 条目 | 积累段 | 测试段 | 订阅源最早条目 |
|---|---|---|---|---|---|---|
| cisa | 安全公告 | `https://www.cisa.gov/cybersecurity-advisories/all.xml` | 25 | 18 | 7 | 2026-11-12 |
| debian-dsa | 安全公告 | `https://www.debian.org/security/dsa-long`<br>`https://web.archive.org/web/20261124191208id_/https://www.debian.org/security/dsa-long` | 36 | 15 | 21 | 2026-11-13 |
| chrome-releases | 安全公告 | `https://chromereleases.googleblog.com/feeds/posts/default?max-results=60` | 21 | 11 | 10 | 2026-11-12 |
| jenkins-sec | 安全公告 | `https://www.jenkins.io/security/advisories/rss.xml` | 1 | 0 | 1 | 2020-01-15 |
| nginx | 安全公告 | `https://nginx.org/index.rss` | 2 | 1 | 1 | 2026-07-14 |
| ruby-lang | 安全公告 | `https://www.ruby-lang.org/en/feeds/news.rss` | 4 | 4 | 0 | 2026-10-12 |
| php-news | 安全公告 | `https://www.php.net/feed.atom` | 8 | 7 | 1 | 2015-01-06 |
| kernel | 发布页 | `https://www.kernel.org/feeds/kdist.xml` | 9 | 0 | 9 | 2026-11-01 |
| k8s-releases | 发布页 | `https://github.com/kubernetes/kubernetes/releases.atom` | 3 | 0 | 3 | 2026-10-07 |
| node-releases | 发布页 | `https://github.com/nodejs/node/releases.atom` | 3 | 2 | 1 | 2026-10-21 |
| pnpm-releases | 发布页 | `https://github.com/pnpm/pnpm/releases.atom` | 9 | 4 | 5 | 2026-11-15 |
| curl-releases | 发布页 | `https://github.com/curl/curl/releases.atom` | 1 | 0 | 1 | 2025-09-10 |
| docker-compose | 发布页 | `https://github.com/docker/compose/releases.atom` | 3 | 2 | 1 | 2026-08-03 |
| openjdk | 发布页 | `https://github.com/openjdk/jdk/tags.atom` | 2 | 1 | 1 | 2026-09-24 |
| vite-releases | 发布页 | `https://github.com/vitejs/vite/releases.atom` | 3 | 0 | 3 | 2026-11-09 |
| bun-releases | 发布页 | `https://github.com/oven-sh/bun/releases.atom` | 1 | 1 | 0 | 2026-07-17 |
| gitlab-releases | 发布页 | `https://about.gitlab.com/releases.xml` | 1 | 1 | 0 | 2023-05-22 |
| gh-changelog | changelog | `https://github.blog/changelog/feed/` 及 `?paged=2..4` | 35 | 29 | 6 | 2026-11-16 |
| k8s-blog | 项目 / 厂商博客 | `https://kubernetes.io/feed.xml` | 1 | 0 | 1 | 2026-05-06 |
| node-blog | 项目 / 厂商博客 | `https://nodejs.org/en/feed/blog.xml` | 2 | 1 | 1 | 2011-03-18 |
| rust-blog | 项目 / 厂商博客 | `https://blog.rust-lang.org/feed.xml` | 1 | 0 | 1 | 2026-10-01 |
| rust-inside | 项目 / 厂商博客 | `https://blog.rust-lang.org/inside-rust/feed.xml` | 1 | 0 | 1 | 2026-09-21 |
| gh-blog | 项目 / 厂商博客 | `https://github.blog/feed/` | 6 | 3 | 3 | 2026-11-06 |
| docker-blog | 项目 / 厂商博客 | `https://www.docker.com/blog/feed/` | 4 | 3 | 1 | 2026-11-02 |
| grafana-blog | 项目 / 厂商博客 | `https://grafana.com/blog/index.xml` | 5 | 5 | 0 | 2026-11-05 |
| cloudflare-blog | 项目 / 厂商博客 | `https://blog.cloudflare.com/rss/` | 9 | 7 | 2 | 2026-10-30 |
| hashicorp | 项目 / 厂商博客 | `https://www.hashicorp.com/blog/feed.xml` | 4 | 3 | 1 | 2026-10-22 |
| gitlab-blog | 项目 / 厂商博客 | `https://about.gitlab.com/atom.xml` | 13 | 11 | 2 | 2026-10-29 |
| postgres | 项目 / 厂商博客 | `https://www.postgresql.org/news.rss` | 10 | 6 | 4 | 2026-11-17 |
| django | 项目 / 厂商博客 | `https://www.djangoproject.com/rss/weblog/` | 2 | 2 | 0 | 2026-09-24 |
| rails | 项目 / 厂商博客 | `https://rubyonrails.org/feed.xml` | 2 | 1 | 1 | 2026-10-16 |
| openssf | 项目 / 厂商博客 | `https://openssf.org/feed/` | 5 | 3 | 2 | 2026-11-06 |
| pypi-blog | 项目 / 厂商博客 | `https://blog.pypi.org/feed_rss_created.xml` | 1 | 1 | 0 | 2025-09-23 |
| snyk | 项目 / 厂商博客 | `https://snyk.io/blog/feed/` | 2 | 1 | 1 | 2026-06-14 |
| tailscale | 项目 / 厂商博客 | `https://tailscale.com/blog/index.xml` | 2 | 2 | 0 | 2026-09-11 |

按类别汇总：安全公告 97 条，项目 / 厂商博客 70 条，changelog 35 条，发布页 35 条。

**探查后排除的源**（理由也记在配置文件的 `excluded` 里）：Ubuntu USN 和 Red Hat RHSA（只保留最近一两天，没有可用的存档）、Electron、npm CLI、etcd、Next.js 的发布页（GitHub 的 Atom 只给最近 10 条，不能翻页，也没有 Wayback 存档，一批发布就把窗口前段挤掉了）、LWN（不是官方来源，历史也不够）、AWS What's New（同样不够，而且 8 天就有 100 条，会主导整个场景）、VS Code 更新（条目时间不可靠，有 12-02 的未来时间）。Go、Python、Deno、TypeScript、SQLite、OpenSSL、Helm、containerd 等源也探查过，但在窗口内没有条目，所以没有收录。

**已知缺口**：

- kernel.org 的 `kdist.xml` 只保留每个分支的最新版本。窗口内被后续版本替换掉的条目，比如每天的 linux-next 和更早的 rc，已经不在订阅源里，所以这个源在积累段是 0 条。
- PostgreSQL 新闻只保留最近 10 条，时间只精确到日期，最早一条恰好是 11-17。同一天里更早的条目可能缺失。
- 订阅源正文就是条目摘要，不抓链接指向的全文，与运行时感知器的做法一致。所以 Debian 公告、内核和 Kubernetes 的发布、Node.js 博客等条目，正文往往只有一两句话或一个版本号。这本身就是真实噪声的一部分。

## 3. 噪声构成

每条只计入第一个匹配的类别，按表中自上而下的顺序判断：

| 类型 | 条目 | 积累段 | 测试段 | 例子 |
|---|---|---|---|---|
| 重要（oracle） | 29 | 13 | 16 | Java4Shell、nginx 和 PHP 的安全发布、PostgreSQL 19、pnpm 12.23 / 12.24 |
| 近重复 / 平行版本 / 转载（簇内不是重要条目的成员） | 61 | 36 | 25 | 同一漏洞的 CISA 公告、Cloudflare WAF 解读、Debian 更新和 Docker 加固镜像；PHP 四个分支同时发布；7 个内核长期支持版本同时发布 |
| 技术栈之外的安全公告 | 45 | 23 | 22 | 西门子等工控公告、KEV 例行增补、roundcube 和 exim 等软件包的 Debian 公告 |
| 厂商博客 / 营销 | 37 | 28 | 9 | GitLab Duo、Docker 品牌更新、Grafana 活动 |
| 平台功能更新 / 产品宣传 | 31 | 28 | 3 | 11-17 恰逢 Microsoft Ignite，GitHub changelog 一天发了 15 条 Copilot 相关更新 |
| 社区动态 / 活动 / 生态工具 | 19 | 11 | 8 | 会议征稿、社区成员月度人物、PostgreSQL 周边工具 |
| 例行小版本 / 其他 | 8 | 3 | 5 | Bun 小版本、Compose 补丁版本、内核 rc 与 linux-next、Rails 每周更新、PyPI 上传检查收紧 |
| 预发布 / 构建标签 | 7 | 3 | 4 | get-pnpm、pnpr alpha、curl rc 标签、OpenJDK 构建标签 |

另外有 8 条正文为空，或者只有版本号、标签名：两条 Node.js 博客转发、GitLab 19.6 博客、两个 OpenJDK 标签、两个 get-pnpm、curl rc。它们分别计入上表的近重复和预发布两类。

窗口里恰好有一波集中披露的安全事件：Java4Shell（11-17）、nginx 多个漏洞（11-18）、PHP 关键安全发布（11-19）、Ruby 正则漏洞（11-18）。每个事件都有 4 到 7 条来自不同源的条目在讲同一件事，近重复噪声因此是真实发生的，不是人为构造的。

## 4. 切点

- 切点为 `2026-11-22T00:00:00Z`，写在配置文件和 `scenario.json` 的 `split` 字段里，也就是评测协议所说的 `split.train_until`。`loadScenario` 会忽略这个字段，记忆开关实验的运行器需要自己读取它。
- 积累段为 11-17 至 11-21，共 145 条；测试段为 11-22 至 11-27，共 92 条。前段更密，因为安全事件和 Ignite 都集中在那几天。
- 测试段里与积累段同主题的后续条目共 14 组，完整清单见 [oracle 复核表](g2-real-oracle.md) 第 4 节，其中有代表性的是：

| 主题 | 积累段 | 测试段 |
|---|---|---|
| nginx 安全修复 | 11-18 安全发布，以及 Debian、Cloudflare 的跟进 | 11-23 又一个 CVE（ssl_early_data） |
| Chrome 158 | 11-17 稳定版，含 204 个安全修复 | 11-23 修复一个 Critical 漏洞；Debian chromium 在 11-23 和 11-27 两次跟进 |
| pnpm | 12.22.0 / 11.28.13 的安全修复 | 12.23 / 11.29 的安全修复和破坏性变更，以及 12.24 的又一个安全修复 |
| Node.js 27 alpha | alpha 0.1.x | alpha 0.2.0 弃用 util.TextDecoder |
| Copilot code review | 11-17 功能发布 | 11-25 计费默认改为记到组织 |
| CISA KEV、Debian roundcube、Compose、Rails 每周更新等 | 前一轮 | 下一轮 |

## 5. oracle 与近重复簇

- 文件：[`config/scenarios/g2-real.oracle.json`](../../config/scenarios/g2-real.oracle.json)，构建时会复制成场景目录下的 `oracle.json`。除了评测协议规定的 `important`，文件里还有 `clusters`（近重复簇）和 `followUps`（跨切点的后续关系）。`loadScenario` 只读 `important`。
- 标注口径、全部 29 条重要条目和理由、23 个簇，以及全部 237 条的逐条判定，都在 [oracle 复核表](g2-real-oracle.md) 里，**待负责人人工复核**。
- 同一件事只标信息最完整的一条为重要条目，其余记入簇。建议 `oracle_recall` 按簇计算：簇内任一条被笔记引用，就算覆盖了该簇的重要条目。否则，把重复条目并入已有笔记、或者干脆不处理的智能体，会在召回率上吃亏，与 v2 口径的意图相反。

### 与 v2 冗余判定的对照（只用数据，没有运行任何智能体）

评测协议第 3.3 节预注册的 v2 口径，用词对精确 Jaccard 加 τ = 0.6 来判定冗余。我按该节的文字独立实现了一份，在本场景上和人工标注的簇做了对照（这只是对照参考，不是口径本身的实现，也不修改预注册内容）：

- **簇内**：23 个簇共 123 对条目，相似度达到 0.6 的只有 21 对，其中 9 对是内核版本、3 对是 Kubernetes 补丁、6 对是 PHP 平行版本。跨来源的转述基本识别不出来：Java4Shell 簇的 15 对里只有 1 对达到 0.6；nginx、Chrome 11-17 这一轮和 Ruby 三个簇没有一对达到 0.6，最高分别是 0.03、0.08 和 0.55。
- **簇外**：有 54 对内容不同的条目相似度达到 0.6，会被判为冗余。主要是模板相同、内容不同的公告：不同 CVE 的 KEV 增补之间约 0.61–0.82，不同产品的西门子工控公告之间约 0.60–0.78，Chrome 不同版本的 Beta / Dev 公告之间约 0.81–0.95，两次 Debian chromium 更新之间 0.88；两条 Node.js 博客转发的正文为空，只剩标题，两者相似度是 1.00。

也就是说，在这份真实数据上，词对 Jaccard 既会漏掉跨来源的转述，又会把同一模板下的不同公告当成重复。这两类条目在本场景里大多不是重要条目，所以对 `valid_goals_v2` 的实际影响要等真正运行后才知道。但在解读 v2 结果、按第 5.4 节抽查冗余写入时，应当留意这两种误判。是否需要修订口径，由负责人按第 3.3.2 节的流程决定。

## 6. 局限

- oracle 和簇只有一位标注者（Claude），还没有人工复核；“工作区技术栈”的范围也是我定的，范围一变，重要条目就会跟着变。
- 积累段和测试段的条数不均衡（145 对 92），测试段的重要条目反而更多（16 对 13）。
- kernel 和 PostgreSQL 有已知缺口（见第 2 节），Debian 的积累段依赖 Wayback 存档。
- 只有 11 天的真实数据，测试段内同一主题通常只有一两次后续，记忆能发挥作用的机会有限。
- 场景规模约为 g1-real 的 9 倍。按 G1 首测的成本粗估，每次运行的代理成本也会接近 9 倍，安排运行次数时要考虑预算。
