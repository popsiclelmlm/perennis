# g2-real 重要条目（oracle）与近重复簇

> **待负责人人工复核。** 本表由 Claude 在任何智能体运行之前标注，没有经过人工复核。复核时直接改 [`config/scenarios/g2-real.oracle.json`](../../config/scenarios/g2-real.oracle.json)，再运行 `pnpm perennis lab build --config config/scenarios/g2-real.json` 重建场景（stream 哈希不会变）。

- 场景说明见 [g2-real 场景](g2-real-scenario.md)。切点 `2026-11-22T00:00Z`：之前为积累段，之后为测试段。
- 重要条目 29 条（积累段 13，测试段 16）；近重复簇 23 个，覆盖 75 条；跨切点的后续关系 14 组。
- “#” 是条目在 `stream.jsonl` 中的行号；“快照”是快照 SHA-256 的前 12 位。

## 1. 标注口径

工作区技术栈：Kubernetes、Node.js、pnpm、Rust、PostgreSQL、Java / OpenJDK、PHP、Ruby / Rails、Django、nginx、Chrome / Chromium、Linux 内核、Docker / Compose / runc、Vite、Jenkins，以及托管平台 GitHub / GitLab。重要 = 这些组件的安全修复、正式或大版本发布、弃用移除与需要动手的平台变更；同一件事只标信息最完整的一条，其余记入近重复簇。

- 同一件事（同一次发布、同一个漏洞的公告、平行版本、各方转述）只标信息最完整的一条，其余记入近重复簇。建议召回率按簇计算：簇内任一条被笔记引用，就算该簇的重要条目被覆盖。
- 跟进条目（例如 11-23 nginx 的新 CVE、11-23 Chrome 的 Critical 修复、pnpm 12.23 和 12.24）是新的事实，单独标为重要，并在第 4 节记为跨切点的后续关系。
- 工控公告（CISA ICS）、KEV 例行增补、技术栈以外软件包的 Debian 安全更新、厂商营销、社区活动、预发布渠道、只有版本号的发布，均不标为重要。
- 拿不准、请复核时重点看的：#129 Rails 每周更新（标了）、#92 GitLab 19.6（标了）、#25 Compose 5.8.0（标了）、#214 Kubernetes 补丁（正文只有链接，沿用 g1-real 的做法标了）、#64 PyPI 上传检查收紧（没标）、#31 Copilot 模型下线（没标）、#184 flatpak 可建 setuid root 文件（没标）。

## 2. 重要条目

| # | 时间（UTC） | 段 | 来源 | 标题 | 理由 |
|---|---|---|---|---|---|
| 9 | 11-17 08:40 | 积累 | node-releases | 2026-11-12, Version 27.0.0-alpha.0.1.0 (Alpha), @aduh95 | Node.js 27 第一个 alpha，带 child_process、crypto 等 semver-minor 变更 |
| 13 | 11-17 12:00 | 积累 | cisa | Critical Java Vulnerability Requires Immediate Patching | Java4Shell（CVE-2026-114938）：HotSpot Base64 解码器内存破坏，可未认证远程执行，CISA 要求立即修补 |
| 25 | 11-17 13:40 | 积累 | docker-compose | v5.8.0 | Docker Compose 5.8.0 新增定时 jobs，需要 Docker Engine 29.10 且扩展默认关闭 |
| 47 | 11-17 19:12 | 积累 | chrome-releases | Stable Channel Update for Desktop | Chrome 158 进入稳定版，含 204 个安全修复 |
| 52 | 11-17 20:20 | 积累 | pnpm-releases | pnpm 12.22.0 | pnpm 12.22.0 安全修复：切换 registry 后会跳过 minimumReleaseAge 和 trustPolicy 检查 |
| 54 | 11-17 21:00 | 积累 | nginx | nginx-1.30.7 stable and nginx-1.31.9 mainline versions have been released, with… | nginx 安全版本 1.30.7 / 1.31.9，修复 resolver UAF、HTTP/2 流控内存破坏、HTTP/3 UAF 等多个 CVE |
| 59 | 11-18 00:00 | 积累 | debian-dsa | DSA-6637-1 needrestart - security update | needrestart 可被本地用户提权到 root，Debian 主机普遍安装 |
| 81 | 11-18 22:00 | 积累 | ruby-lang | Security advisories: multiple vulnerabilities in Regexp and String case convers… | Ruby 正则与字符串大小写转换共 7 个漏洞，已有可 RCE 的 PoC；给出修复版本 4.0.10 / 3.4.13 / 3.3.14 |
| 100 | 11-19 00:00 | 积累 | postgres | PostgreSQL 19 Released! | PostgreSQL 19 正式发布 |
| 92 | 11-19 00:00 | 积累 | gitlab-releases | GitLab 19.6 release notes | GitLab 19.6 月度版本，升级前要看弃用与移除说明 |
| 114 | 11-19 14:01 | 积累 | php-news | PHP 8.6.0 Released! | PHP 8.6.0 大版本发布，带新的语言特性 |
| 129 | 11-20 00:00 | 积累 | rails | Securing Rails | Rails 安全加固：Rack multipart 拒绝任意编码（已回移到旧版本），新应用默认值更安全 |
| 142 | 11-20 20:00 | 积累 | cloudflare-blog | How Cloudflare WAF helps protect against phpAfterShell and other critical PHP f… | 本轮 PHP 安全发布中唯一写明 CVE（phpAfterShell，会话处理器 RCE，CVSS 9.2）、全部修复版本和另外 16 个漏洞的条目 |
| 151 | 11-22 00:00 | 测试 | debian-dsa | DSA-6652-1 linux - security update | Debian 内核安全更新，可致提权 |
| 147 | 11-22 00:00 | 测试 | debian-dsa | DSA-6648-1 python-django - security update | Django 多个安全问题（权限绕过、XSS 等），Debian 已出更新 |
| 154 | 11-22 13:22 | 测试 | pnpm-releases | pnpm 12.23 | pnpm 12.23：不再从配置文件读 otp、凭据只走 HTTPS（安全修复），并移除 platform variants（破坏性变更） |
| 157 | 11-22 21:00 | 测试 | nginx | nginx-1.30.8 stable and nginx-1.31.10 mainline versions have been released, wit… | nginx 又一个安全版本（ssl_early_data 导致 CPU 耗尽，CVE-2026-132779），接续 11-18 的安全发布 |
| 171 | 11-23 10:29 | 测试 | gh-changelog | Usage reports will include a user ID column starting December 1 | 12-01 起用量报告插入 user_id 列，按列位置读取的脚本会错位 |
| 174 | 11-23 15:28 | 测试 | gh-changelog | Code coverage uploads now flag invalid report formats | 上传非 Cobertura 格式的覆盖率报告，现在会让 CI 步骤直接失败 |
| 175 | 11-23 16:00 | 测试 | k8s-blog | Kubernetes v1.38 Sneak Peek | Kubernetes v1.38 计划中的弃用与移除 |
| 181 | 11-23 20:52 | 测试 | chrome-releases | Stable Channel Update for Desktop | Chrome 158 稳定版更新，修复 Critical 漏洞 CVE-2026-134401 |
| 202 | 11-25 00:00 | 测试 | debian-dsa | DSA-6656-1 runc - security update | runc 漏洞可致容器逃逸 |
| 212 | 11-25 12:00 | 测试 | jenkins-sec | Jenkins Security Advisory 2026-11-25 | Jenkins 安全公告，涉及 Script Security、Pipeline: Groovy 等核心插件 |
| 214 | 11-25 14:55 | 测试 | k8s-releases | v1.37.3 | Kubernetes 当前主线的补丁版本 v1.37.3 |
| 220 | 11-25 22:18 | 测试 | gh-changelog | Copilot code review billing will default to the organization | 12-30 起未做选择的 Copilot code review 费用默认记到组织 |
| 222 | 11-26 10:29 | 测试 | node-releases | 2026-11-26, Version 27.0.0-alpha.0.2.0 (Alpha), @aduh95 | Node.js 27 第二个 alpha，弃用 util.TextDecoder / util.TextEncoder |
| 225 | 11-26 11:05 | 测试 | vite-releases | v8.4.0 | Vite 8.4.0 正式版，新增 server.fs.strict: 'extended' 等 |
| 226 | 11-26 14:31 | 测试 | pnpm-releases | pnpm 12.24 | pnpm 12.24 安全修复：tarball 按 npm 的方式读取，否则拒绝；approve 不再授予全部权限 |
| 228 | 11-27 00:00 | 测试 | rust-blog | Announcing Rust 1.100.1 | Rust 1.100.1 点版本，修复 Iterator 推断回归 |

## 3. 近重复簇

簇内条目讲的是同一件事；加粗的是重要条目。#121 同时属于 Java4Shell 和 nginx 两个簇。

| 簇 | 讲的是什么 | 条目 |
|---|---|---|
| java4shell | Java4Shell（CVE-2026-114938）的公告、WAF 防护、发行版与镜像修复 | **13**, 68, 95, 96, 121, 125 |
| nginx-1118 | 11-18 nginx 安全发布及其转述（nginx2root）、Debian 更新、加固镜像 | **54**, 98, 131, 121 |
| php-security-1119 | 11-19 PHP 安全发布：预告、四个分支的平行版本、Debian 更新、phpAfterShell 解读 | 73, 110, 111, 112, 113, 97, **142** |
| ruby-security-1118 | Ruby 安全公告、三个分支的平行版本、Debian 更新、ruby2shell 解读 | **81**, 82, 83, 84, 126, 143 |
| chrome-158-stable-1117 | 11-17 这一轮稳定版：桌面、Android、ChromeOS，以及同期的 Extended Stable | **47**, 48, 103, 29 |
| chrome-158-stable-1123 | 11-23 这一轮稳定版：桌面、Extended Stable、Android、iOS、ChromeOS，以及 Debian chromium | **181**, 180, 182, 177, 187, 160 |
| chrome-159-beta-1118 | Chrome 159 Beta 各平台 | 66, 70, 75 |
| chrome-159-early-stable-1118 | Chrome 159 早期稳定版（桌面、Android） | 76, 79 |
| chrome-160-dev-1120 | Chrome 160 Dev 各平台 | 140, 141 |
| chrome-159-beta-1124 | Chrome 159 Beta 各平台（第二轮） | 193, 198 |
| chrome-159-early-stable-1124 | Chrome 159 早期稳定版（第二轮） | 197, 199 |
| pnpm-security-1117 | pnpm 11.x 与 12.x 同一个安全修复的平行版本 | 50, **52** |
| pnpm-1122 | pnpm 12.23 / 11.29 平行版本与 pnpr 同步移除 platform variants | **154**, 156, 155 |
| node-27-alpha-0.1 | Node.js 27 alpha 0.1.x：两条发布与博客转发（博客正文为空） | 8, **9**, 10 |
| node-27-alpha-0.2 | Node.js 27 alpha 0.2.0 发布与博客转发（博客正文为空） | **222**, 223 |
| gitlab-19.6 | GitLab 19.6：发布说明与博客（博客正文为空） | **92**, 93 |
| needrestart | needrestart 安全更新及其回归修复 | **59**, 94 |
| siemens-node2shell | 两条西门子公告的摘要相同，都在说 10 月的 Node2Shell | 16, 17 |
| kernel-1123 | 11-23 同时发布的 7 个内核稳定 / 长期支持版本（正文只有版本号） | 164, 165, 166, 167, 168, 169, 170 |
| k8s-patch-1125 | Kubernetes 三条平行补丁版本（正文只有 CHANGELOG 链接） | **214**, 215, 216 |
| debian-mozilla-1125 | Firefox ESR 与 Thunderbird 的同一批 Mozilla 安全修复 | 207, 208 |
| vite-8.4 | Vite 8.4.0-beta.2 与 8.4.0 正式版（特性列表大量重合） | 209, **225** |
| gemini-4-neon | Gemini 4 Neon 上架 GitHub Copilot 与 GitLab Duo（厂商转述同一发布） | 78, 201 |

## 4. 跨切点的后续关系

测试段里与积累段同主题的后续条目，记忆可以在这些地方发挥作用；加粗的是重要条目。

| 主题 | 积累段 | 测试段 |
|---|---|---|
| nginx 安全修复 | **54**, 98, 131 | **157** |
| Chrome 158 稳定版与 Debian chromium | **47**, 48, 103, 29 | **181**, 180, 182, 177, 187, 160, 232 |
| Chrome 159 Beta / 早期稳定版 | 66, 70, 75, 76, 79 | 193, 197, 198, 199 |
| pnpm 发布与安全修复 | 26, 49, 50, **52** | 153, **154**, 155, 156, **226** |
| Node.js 27 alpha | 8, **9**, 10 | **222**, 223 |
| Docker Compose | 11, **25** | 235 |
| Copilot code review | 41 | **220** |
| GitHub secret scanning | 34 | 176 |
| Rails 每周更新 | **129** | 233 |
| Gemini 4 Neon | 78 | 201 |
| CISA KEV 例行增补 | 12, 65, 133 | 172, 189, 211, 234 |
| Debian roundcube | 3 | 205 |
| OpenJDK 28 构建标签 | 119 | 227 |
| ChromeOS 稳定版 | 103 | 187 |

## 5. 全部条目

“理由”一列：重要条目写标注理由，其余写不标的原因。

| # | 时间（UTC） | 段 | 来源 | 标题 | 快照 | 重要 | 近重复簇 | 理由 |
|---|---|---|---|---|---|---|---|---|
| 1 | 11-17 00:00 | 积累 | gitlab-blog | What CISA’s new cyber strategy means for how you ship software | dabfb2f30c3a |  |  | 厂商博客 / 营销 |
| 2 | 11-17 00:00 | 积累 | debian-dsa | DSA-6618-2 openexr - regression update | 089ab7396b9f |  |  | 上一轮 DSA 的构建回归修复 |
| 3 | 11-17 00:00 | 积累 | debian-dsa | DSA-6634-1 roundcube - security update | 9c207eb72ae1 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 4 | 11-17 00:00 | 积累 | postgres | PG_CVE 1.1.1 Released | 4207e239a095 |  |  | 生态工具或社区公告 |
| 5 | 11-17 00:00 | 积累 | postgres | pg_fastload 1.0.0 released: parallel bulk loading for PostgreSQL | 078fd442e916 |  |  | 生态工具或社区公告 |
| 6 | 11-17 00:09 | 积累 | gh-changelog | Dependabot alert dismissal requests now last one year | 9a85bf366db3 |  |  | 小改动 |
| 7 | 11-17 08:00 | 积累 | hashicorp | From exposed secrets to managed credentials: Reducing credential risk across th… | 48f9c3b63e36 |  |  | 厂商博客 / 营销 |
| 8 | 11-17 08:40 | 积累 | node-releases | 2026-11-16, Version 27.0.0-alpha.0.1.1 (Alpha), @aduh95 | fb2c3f09a4bd |  | node-27-alpha-0.1 | alpha 小修订（macOS 公证） |
| 9 | 11-17 08:40 | 积累 | node-releases | 2026-11-12, Version 27.0.0-alpha.0.1.0 (Alpha), @aduh95 | 8ce92602ddd4 | ✅ | node-27-alpha-0.1 | Node.js 27 第一个 alpha，带 child_process、crypto 等 semver-minor 变更 |
| 10 | 11-17 08:41 | 积累 | node-blog | Node.js 27.0.0-alpha.0.1.1 (Alpha) | e37f3b638bbb |  | node-27-alpha-0.1 | 博客转发，正文为空 |
| 11 | 11-17 09:05 | 积累 | docker-compose | v5.7.2 | 6c330503b598 |  |  | 补丁版本，例行修复 |
| 12 | 11-17 12:00 | 积累 | cisa | CISA Adds One Known Exploited Vulnerability to Catalog | 310b640de850 |  |  | KEV 例行增补，未涉及工作区技术栈 |
| 13 | 11-17 12:00 | 积累 | cisa | Critical Java Vulnerability Requires Immediate Patching | 978e944f1992 | ✅ | java4shell | Java4Shell（CVE-2026-114938）：HotSpot Base64 解码器内存破坏，可未认证远程执行，CISA 要求立即修补 |
| 14 | 11-17 12:00 | 积累 | cisa | Dorsett Controls InfoScan | 24c66db9ee62 |  |  | 工控公告，与工作区技术栈无关 |
| 15 | 11-17 12:00 | 积累 | cisa | Siemens .NET Client Library for SIMATIC S7 Webserver API | 435c1b28fb7a |  |  | 工控公告，与工作区技术栈无关 |
| 16 | 11-17 12:00 | 积累 | cisa | Siemens Industrial Automation Software Products | 7ad0721cebf2 |  | siemens-node2shell | 与下一条摘要相同，转述 10 月的 Node2Shell |
| 17 | 11-17 12:00 | 积累 | cisa | Siemens Industrial Software Products | 4b1c7bbc3f3b |  | siemens-node2shell | 与上一条摘要相同，转述 10 月的 Node2Shell |
| 18 | 11-17 12:00 | 积累 | cisa | Siemens Mendix Studio Pro | 2c8eec088581 |  |  | 工控公告，与工作区技术栈无关 |
| 19 | 11-17 12:00 | 积累 | cisa | Siemens ROS# | ee3b3b9a84eb |  |  | 工控公告，与工作区技术栈无关 |
| 20 | 11-17 12:00 | 积累 | cisa | Siemens RUGGEDCOM APE1808 | 02e5bf8440a5 |  |  | 工控公告，与工作区技术栈无关 |
| 21 | 11-17 12:00 | 积累 | cisa | Siemens SIMATIC | 50673c5f6915 |  |  | 工控公告，与工作区技术栈无关 |
| 22 | 11-17 12:00 | 积累 | cisa | Siemens SIMATIC WinCC | abed7131d93f |  |  | 工控公告，与工作区技术栈无关 |
| 23 | 11-17 12:00 | 积累 | cisa | Siemens Simcenter Femap | 8ac607f24056 |  |  | 工控公告，与工作区技术栈无关 |
| 24 | 11-17 12:00 | 积累 | cisa | Siemens meta-iot2050 | 7689489a81b5 |  |  | 工控公告，与工作区技术栈无关 |
| 25 | 11-17 13:40 | 积累 | docker-compose | v5.8.0 | 7697fc0fdbd0 | ✅ |  | Docker Compose 5.8.0 新增定时 jobs，需要 Docker Engine 29.10 且扩展默认关闭 |
| 26 | 11-17 16:07 | 积累 | pnpm-releases | get-pnpm@0.0.13 | 160beec72e3f |  |  | 安装器或 registry 的预发布版本 |
| 27 | 11-17 16:45 | 积累 | tailscale | Netmap caching: keeping Tailscale up on iffy connections | 36e65292da99 |  |  | 厂商博客 / 营销 |
| 28 | 11-17 16:53 | 积累 | grafana-blog | Find the log line that matters faster with full-text search in Grafana Cloud Lo… | dfee406c053c |  |  | 厂商博客 / 营销 |
| 29 | 11-17 17:01 | 积累 | chrome-releases | Extended Stable Update for Desktop | bc50acc12834 |  | chrome-158-stable-1117 | 同一轮的 Extended Stable |
| 30 | 11-17 18:00 | 积累 | gh-changelog | Let GitHub Copilot interact with your browser | 485a9b78d531 |  |  | 平台功能更新或产品宣传 |
| 31 | 11-17 18:00 | 积累 | gh-changelog | Upcoming deprecation of MAI-Code-1.1-Flash in December | 7aa133e120db |  |  | Copilot 模型下线预告，影响面小 |
| 32 | 11-17 18:00 | 积累 | gh-changelog | GitHub Event Streams is now in preview | 1181c00c7fda |  |  | 平台功能更新或产品宣传 |
| 33 | 11-17 18:00 | 积累 | gh-changelog | GitHub Copilot benchmarks site adds harness comparisons | bfc5db293519 |  |  | 平台功能更新或产品宣传 |
| 34 | 11-17 18:00 | 积累 | gh-changelog | Secret scanning on demand for developers and agents | bd30a721478f |  |  | Copilot 功能宣传 |
| 35 | 11-17 18:00 | 积累 | gh-changelog | GitHub Copilot Evals is now in public preview | d6e4291f649d |  |  | 平台功能更新或产品宣传 |
| 36 | 11-17 18:00 | 积累 | gh-changelog | GitHub Copilot CLI adds Microsoft Entra sign-in as a preview | 0e7d0834ee58 |  |  | 平台功能更新或产品宣传 |
| 37 | 11-17 18:00 | 积累 | gh-changelog | Track Copilot code review outcomes in Repository insights | 2a2492b2a120 |  |  | 平台功能更新或产品宣传 |
| 38 | 11-17 18:00 | 积累 | gh-changelog | GitHub Copilot in JetBrains, Ignite releases | 2386ac4140ca |  |  | 平台功能更新或产品宣传 |
| 39 | 11-17 18:00 | 积累 | gh-changelog | Monitor GitHub Copilot activity through Microsoft Agent 365 | 4b16b55aa288 |  |  | 平台功能更新或产品宣传 |
| 40 | 11-17 18:01 | 积累 | gh-changelog | MAI Code 2 and MAI Code 2 Flash in GitHub Copilot | 42ec337f3162 |  |  | 平台功能更新或产品宣传 |
| 41 | 11-17 18:02 | 积累 | gh-changelog | Copilot code review: Adaptive effort, secret detection, and more | a02fe472f654 |  |  | Copilot 功能宣传 |
| 42 | 11-17 18:03 | 积累 | gh-changelog | GitHub Copilot app, Microsoft Ignite releases | d7877257f035 |  |  | 平台功能更新或产品宣传 |
| 43 | 11-17 18:04 | 积累 | gh-changelog | GitHub Copilot Fusion updates: more availability, benchmarks, and models | dff16187de36 |  |  | 平台功能更新或产品宣传 |
| 44 | 11-17 18:20 | 积累 | gh-blog | Building the Agent Host Protocol for sessions that continue across devices | fef85d4c6579 |  |  | 厂商博客 / 营销 |
| 45 | 11-17 18:29 | 积累 | gh-blog | Maintainers don’t need more AI bug reports. They need fixes. | 4c50ef258f29 |  |  | 厂商博客 / 营销 |
| 46 | 11-17 19:12 | 积累 | openssf | Clearer Security Signals: Making Attestations Comprehensible for PyPI Users | 17346c51de98 |  |  | PyPI 证明展示改进 |
| 47 | 11-17 19:12 | 积累 | chrome-releases | Stable Channel Update for Desktop | bd0f97b9f6cd | ✅ | chrome-158-stable-1117 | Chrome 158 进入稳定版，含 204 个安全修复 |
| 48 | 11-17 19:57 | 积累 | chrome-releases | Chrome for Android Update | f6aa5c948bf0 |  | chrome-158-stable-1117 | 同一轮稳定版的平行平台 |
| 49 | 11-17 20:02 | 积累 | pnpm-releases | pnpr 0.1.0-alpha.21 | b6184aba19a9 |  |  | 安装器或 registry 的预发布版本 |
| 50 | 11-17 20:12 | 积累 | pnpm-releases | pnpm 11.28.13 | 989b3894ee25 |  | pnpm-security-1117 | pnpm 11.x 的同一安全修复（平行版本） |
| 51 | 11-17 20:20 | 积累 | gh-changelog | OpenAI’s GPT-6.2 Astra and GPT-6.2 Sol now available | 579c03dbb0af |  |  | 平台功能更新或产品宣传 |
| 52 | 11-17 20:20 | 积累 | pnpm-releases | pnpm 12.22.0 | 7b1da050d276 | ✅ | pnpm-security-1117 | pnpm 12.22.0 安全修复：切换 registry 后会跳过 minimumReleaseAge 和 trustPolicy 检查 |
| 53 | 11-17 20:24 | 积累 | cloudflare-blog | Quad9’s withdrawal from France: A canary in the coal mine | 0370ffa09a5b |  |  | 厂商博客 / 营销 |
| 54 | 11-17 21:00 | 积累 | nginx | nginx-1.30.7 stable and nginx-1.31.9 mainline versions have been released, with… | fb537d491a86 | ✅ | nginx-1118 | nginx 安全版本 1.30.7 / 1.31.9，修复 resolver UAF、HTTP/2 流控内存破坏、HTTP/3 UAF 等多个 CVE |
| 55 | 11-18 00:00 | 积累 | gitlab-blog | Agentic engineering with GitLab and your local agent: A walkthrough | 634d10b5f86c |  |  | 厂商博客 / 营销 |
| 56 | 11-18 00:00 | 积累 | gitlab-blog | GitLab Transcend Hackathon: Meet the 'Life After Code' winners | d6ba2d8837d4 |  |  | 厂商博客 / 营销 |
| 57 | 11-18 00:00 | 积累 | debian-dsa | DSA-6635-1 libreoffice - security update | 879c113bf204 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 58 | 11-18 00:00 | 积累 | debian-dsa | DSA-6636-1 libvisio - security update | a806b68ccef1 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 59 | 11-18 00:00 | 积累 | debian-dsa | DSA-6637-1 needrestart - security update | 5774c2bc22ea | ✅ | needrestart | needrestart 可被本地用户提权到 root，Debian 主机普遍安装 |
| 60 | 11-18 00:00 | 积累 | debian-dsa | DSA-6638-1 haproxy - security update | bcd7e3e79676 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 61 | 11-18 00:00 | 积累 | postgres | pgjumbo: a new free desktop client for PostgreSQL | 93c9cdc927ac |  |  | 生态工具或社区公告 |
| 62 | 11-18 00:00 | 积累 | postgres | pgSherpa: a free PostgreSQL monitoring companion for macOS | d458d47c5180 |  |  | 生态工具或社区公告 |
| 63 | 11-18 00:00 | 积累 | postgres | WAL-G 3.0.10 released | 62aae9f72f9d |  |  | 生态工具或社区公告 |
| 64 | 11-18 06:09 | 积累 | pypi-blog | Stricter checks for uploaded distributions on PyPI | fac9386eb8a9 |  |  | PyPI 上传检查收紧，只影响发布者 |
| 65 | 11-18 12:00 | 积累 | cisa | CISA Adds Four Known Exploited Vulnerabilities to Catalog | 5fe6952db966 |  |  | KEV 例行增补，未涉及工作区技术栈 |
| 66 | 11-18 12:28 | 积累 | chrome-releases | Chrome Beta for Android Update | 7c68b8bfedc8 |  | chrome-159-beta-1118 | 预发布渠道 |
| 67 | 11-18 14:00 | 积累 | docker-blog | The Trust Layer: Securing Agentic AI with Docker AI Governance | 78f207f60bef |  |  | 厂商博客 / 营销 |
| 68 | 11-18 14:52 | 积累 | cloudflare-blog | How Cloudflare WAF helps protect against Java4Shell (CVE-2026-114938) | e9fed10cf08d |  | java4shell | 第三方 WAF 防护说明，转述 Java4Shell |
| 69 | 11-18 16:00 | 积累 | gh-changelog | Customize GitHub Copilot for your team | f325e5c1a42e |  |  | 平台功能更新或产品宣传 |
| 70 | 11-18 16:28 | 积累 | chrome-releases | Chrome Beta for iOS Update | 8f8d36f124b0 |  | chrome-159-beta-1118 | 预发布渠道 |
| 71 | 11-18 16:54 | 积累 | gh-changelog | Security risk assessments run automatically on GitHub Team | 2af4b5aaa35a |  |  | 平台功能更新或产品宣传 |
| 72 | 11-18 17:00 | 积累 | hashicorp | Building a secure foundation for AI on Kubernetes with HashiCorp Vault | 9e14276f7d6c |  |  | 厂商博客 / 营销 |
| 73 | 11-18 17:09 | 积累 | php-news | Upcoming Critical PHP Security Release | 8e964f1d3abd |  | php-security-1119 | 安全发布预告，无版本与细节 |
| 74 | 11-18 17:48 | 积累 | grafana-blog | ObservabilityCON on the Road: New sessions coming to you in 2027 | 79f3b4a046db |  |  | 厂商博客 / 营销 |
| 75 | 11-18 18:28 | 积累 | chrome-releases | Chrome Beta for Desktop Update | f7be5d866f83 |  | chrome-159-beta-1118 | 预发布渠道 |
| 76 | 11-18 18:58 | 积累 | chrome-releases | Early Stable Update for Desktop | 19078770107b |  | chrome-159-early-stable-1118 | 早期稳定版，小比例推送 |
| 77 | 11-18 19:17 | 积累 | openssf | What’s in the SOSS? Podcast #78 – S3E30 From Signal Processing to Open Source S… | cf9bc9383ddb |  |  | 社区动态 |
| 78 | 11-18 21:49 | 积累 | gh-changelog | Gemini 4 Neon in GitHub Copilot | 1e7b3b771a6c |  | gemini-4-neon | 平台功能更新或产品宣传 |
| 79 | 11-18 22:00 | 积累 | chrome-releases | Chrome for Android Update | b2441405eeab |  | chrome-159-early-stable-1118 | 早期稳定版，小比例推送 |
| 80 | 11-18 22:00 | 积累 | cloudflare-blog | An updated Clairic and Clairic-flash are now open-weight, from the new Workers … | 76049888ca88 |  |  | 厂商博客 / 营销 |
| 81 | 11-18 22:00 | 积累 | ruby-lang | Security advisories: multiple vulnerabilities in Regexp and String case convers… | 59ef2fdafe84 | ✅ | ruby-security-1118 | Ruby 正则与字符串大小写转换共 7 个漏洞，已有可 RCE 的 PoC；给出修复版本 4.0.10 / 3.4.13 / 3.3.14 |
| 82 | 11-18 22:00 | 积累 | ruby-lang | Ruby 3.3.14 Released | 181563f87a64 |  | ruby-security-1118 | 平行安全版本，细节见安全公告 |
| 83 | 11-18 22:00 | 积累 | ruby-lang | Ruby 3.4.13 Released | 752c104f0c4e |  | ruby-security-1118 | 平行安全版本，细节见安全公告 |
| 84 | 11-18 22:00 | 积累 | ruby-lang | Ruby 4.0.10 Released | 179ddeedc767 |  | ruby-security-1118 | 平行安全版本，细节见安全公告 |
| 85 | 11-18 22:04 | 积累 | gh-changelog | Connect Supabase, Box, Calendly, and more to Copilot | 07a9726820ff |  |  | 平台功能更新或产品宣传 |
| 86 | 11-19 00:00 | 积累 | gitlab-blog | The best way to use your coding agents with GitLab | a7d84dabc90a |  |  | 厂商博客 / 营销 |
| 87 | 11-19 00:00 | 积累 | gitlab-blog | Duo Agent Platform now does up to 2x more per GitLab Credit | d5e9065fe0d4 |  |  | 厂商博客 / 营销 |
| 88 | 11-19 00:00 | 积累 | gitlab-blog | Cut your vulnerability backlog with agentic remediation | b2be4e2b2602 |  |  | 厂商博客 / 营销 |
| 89 | 11-19 00:00 | 积累 | gitlab-blog | Keep recurring work moving with scheduled automations | 69401a4c384a |  |  | 厂商博客 / 营销 |
| 90 | 11-19 00:00 | 积累 | gitlab-blog | Turn Slack conversations into trusted software, faster | 7f2db562b5e3 |  |  | 厂商博客 / 营销 |
| 91 | 11-19 00:00 | 积累 | gitlab-blog | Rotate a leaked GitLab token and let GitLab Duo fix the code | 300ec35c6c6a |  |  | 厂商博客 / 营销 |
| 92 | 11-19 00:00 | 积累 | gitlab-releases | GitLab 19.6 release notes | 3f98702c7558 | ✅ | gitlab-19.6 | GitLab 19.6 月度版本，升级前要看弃用与移除说明 |
| 93 | 11-19 00:00 | 积累 | gitlab-blog | GitLab 19.6 released | eaa60decdc65 |  | gitlab-19.6 | 博客转发，正文为空 |
| 94 | 11-19 00:00 | 积累 | debian-dsa | DSA-6637-2 needrestart - regression update | 3b2b2957168d |  | needrestart | 上一条 DSA 的回归修复 |
| 95 | 11-19 00:00 | 积累 | debian-dsa | DSA-6639-1 openjdk-21 - security update | be22e69f6308 |  | java4shell | Debian 的 Java4Shell 修复（平行包） |
| 96 | 11-19 00:00 | 积累 | debian-dsa | DSA-6640-1 openjdk-25 - security update | 08aca9ed7272 |  | java4shell | Debian 的 Java4Shell 修复（平行包） |
| 97 | 11-19 00:00 | 积累 | debian-dsa | DSA-6641-1 php8.4 - security update | 5edb7d970641 |  | php-security-1119 | Debian 的 PHP 修复，转述 |
| 98 | 11-19 00:00 | 积累 | debian-dsa | DSA-6642-1 nginx - security update | 00524cd3cbf1 |  | nginx-1118 | Debian 的 nginx 修复，转述 |
| 99 | 11-19 00:00 | 积累 | debian-dsa | DSA-6643-1 pam-mysql - security update | a47265680592 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 100 | 11-19 00:00 | 积累 | postgres | PostgreSQL 19 Released! | 66d24cb0d79c | ✅ |  | PostgreSQL 19 正式发布 |
| 101 | 11-19 00:00 | 积累 | gh-changelog | Wait for pull request events with GitHub CLI | 445168790850 |  |  | CLI 小功能 |
| 102 | 11-19 04:00 | 积累 | snyk | Why the Harness Matters: Early Lessons From the Evo Code Scanning Agent Preview | 64447265f3ed |  |  | 厂商博客 / 营销 |
| 103 | 11-19 05:16 | 积累 | chrome-releases | Stable Channel Update for ChromeOS / ChromeOS Flex | 33cea0fb9b3d |  | chrome-158-stable-1117 | 同一轮稳定版的平行平台 |
| 104 | 11-19 08:27 | 积累 | gh-changelog | S3 audit log streaming with OpenID Connect expands to GHE.com | 79c7c70583bd |  |  | 平台功能更新或产品宣传 |
| 105 | 11-19 08:48 | 积累 | bun-releases | Bun v1.4.5 | e5cd766f7c94 |  |  | 不在技术栈内的运行时小版本 |
| 106 | 11-19 12:00 | 积累 | cisa | Autonomy Logic OpenPLC Runtime | 0a5baf2f638d |  |  | 工控公告，与工作区技术栈无关 |
| 107 | 11-19 12:00 | 积累 | cisa | Elecbrakes EB2, VM1, ELBC2000 | b08f183cf925 |  |  | 工控公告，与工作区技术栈无关 |
| 108 | 11-19 12:00 | 积累 | cisa | libumqtt | b98c6eeaec02 |  |  | 工控公告，与工作区技术栈无关 |
| 109 | 11-19 14:00 | 积累 | cloudflare-blog | Internet traffic and attacks during the 2026 U.S. midterm elections | 0fc717087390 |  |  | 厂商博客 / 营销 |
| 110 | 11-19 14:00 | 积累 | php-news | PHP 8.2.36 Released! | 8b34f59c0237 |  | php-security-1119 | 平行安全版本，正文只说“这是安全发布” |
| 111 | 11-19 14:00 | 积累 | php-news | PHP 8.3.37 Released! | b4d7a956bfcf |  | php-security-1119 | 平行安全版本，正文只说“这是安全发布” |
| 112 | 11-19 14:00 | 积累 | php-news | PHP 8.4.28 Released! | 8e326837daae |  | php-security-1119 | 平行安全版本，正文只说“这是安全发布” |
| 113 | 11-19 14:00 | 积累 | php-news | PHP 8.5.13 Released! | b9f24240d8b0 |  | php-security-1119 | 平行安全版本，正文只说“这是安全发布” |
| 114 | 11-19 14:01 | 积累 | php-news | PHP 8.6.0 Released! | 270f29f4c53f | ✅ |  | PHP 8.6.0 大版本发布，带新的语言特性 |
| 115 | 11-19 15:22 | 积累 | grafana-blog | Bring charts, queries, and context into one shareable document: Introducing Gra… | 65a68c30c2f0 |  |  | 厂商博客 / 营销 |
| 116 | 11-19 16:00 | 积累 | gh-blog | The best things in open source are built together | 156abebe48a0 |  |  | 厂商博客 / 营销 |
| 117 | 11-19 16:32 | 积累 | grafana-blog | Grafana Labs’ First Executive Briefing Center Coming to Ginza | e7a5ff3b1c96 |  |  | 厂商博客 / 营销 |
| 118 | 11-19 17:00 | 积累 | docker-blog | Meet the New Docker: Built to Run on Trust | 81ba14ca2dc4 |  |  | 厂商博客 / 营销 |
| 119 | 11-19 17:06 | 积累 | openjdk | jdk-28+25 | bd9243202c57 |  |  | 构建标签，无正文 |
| 120 | 11-19 17:22 | 积累 | django | 2026 Malcolm Tredinnick Memorial Prize awarded to Raffaella Suardini | 56c2b5f50f7a |  |  | 社区动态 |
| 121 | 11-19 17:38 | 积累 | docker-blog | Docker patches Java4Shell and the NGINX HTTP/2 with Docker Hardened Images | 13854b3ece76 |  | java4shell, nginx-1118 | 镜像厂商转述 Java4Shell 与 nginx 修复 |
| 122 | 11-19 18:48 | 积累 | gh-changelog | Red Hat Enterprise Linux runner images now generally available | a1e348bb9075 |  |  | 平台功能更新或产品宣传 |
| 123 | 11-19 18:50 | 积累 | gh-changelog | Enterprise Live Migrations from Azure DevOps generally available | a0dd0d1173ee |  |  | 平台功能更新或产品宣传 |
| 124 | 11-19 21:22 | 积累 | openssf | What Did The OpenSSF Global Cyber Policy Working Group Learn in Prague at Open … | 844bab219640 |  |  | 社区动态 |
| 125 | 11-20 00:00 | 积累 | gitlab-blog | Java4Shell: GitLab helps find and remediate a critical Java flaw | d59d973073ed |  | java4shell | 厂商自评 Java4Shell 影响，转述 |
| 126 | 11-20 00:00 | 积累 | debian-dsa | DSA-6644-1 ruby3.3 - security update | cd8222b52cb5 |  | ruby-security-1118 | Debian 的 Ruby 修复，转述 |
| 127 | 11-20 00:00 | 积累 | debian-dsa | DSA-6645-1 libgd2 - security update | 28b94d8896f6 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 128 | 11-20 00:00 | 积累 | debian-dsa | DSA-6646-1 gpgme1.0 - security update | 01c5a4badae5 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 129 | 11-20 00:00 | 积累 | rails | Securing Rails | 850c247cf269 | ✅ |  | Rails 安全加固：Rack multipart 拒绝任意编码（已回移到旧版本），新应用默认值更安全 |
| 130 | 11-20 00:02 | 积累 | gh-changelog | Improvements on the pull request overview in public preview | 1da0f2274e03 |  |  | 平台功能更新或产品宣传 |
| 131 | 11-20 01:58 | 积累 | cloudflare-blog | nginx2root: Five new nginx vulnerabilities, and how Cloudflare protects origins… | cc276009a17d |  | nginx-1118 | 第三方解读 11-18 的 nginx 漏洞 |
| 132 | 11-20 02:06 | 积累 | gh-changelog | GitHub Desktop now supports multiple accounts per host | afb88362d789 |  |  | 平台功能更新或产品宣传 |
| 133 | 11-20 12:00 | 积累 | cisa | CISA Adds Four Known Exploited Vulnerabilities to Catalog | 907da0d73890 |  |  | KEV 例行增补，未涉及工作区技术栈 |
| 134 | 11-20 13:00 | 积累 | django | DSF member of the month - Johannes Maron | 3fd328f12435 |  |  | 社区动态 |
| 135 | 11-20 13:54 | 积累 | php-news | PHP Conference Kansai 2026 (JAPAN) | 4ba8047c868d |  |  | 社区活动 |
| 136 | 11-20 14:12 | 积累 | gh-changelog | Pin your favorite repositories to your dashboard | ef2afb5bd4ec |  |  | 已回滚的界面改动 |
| 137 | 11-20 15:00 | 积累 | tailscale | Working remotely, staying connected: why digital security matters in the outdoo… | dd7a7d23cbe5 |  |  | 厂商博客 / 营销 |
| 138 | 11-20 15:07 | 积累 | grafana-blog | From AI agents to fishing dashboards: The latest stories from Unprompted, the G… | 02d679869759 |  |  | 厂商博客 / 营销 |
| 139 | 11-20 17:00 | 积累 | hashicorp | Nomad in 2026: A Year of Scale, Security, and Ecosystem Velocity | 25fa68e155b2 |  |  | 厂商博客 / 营销 |
| 140 | 11-20 17:58 | 积累 | chrome-releases | Chrome Dev for Desktop Update | 31dd0e51250f |  | chrome-160-dev-1120 | 预发布渠道 |
| 141 | 11-20 19:13 | 积累 | chrome-releases | Chrome Dev for Android Update | 88356570ca76 |  | chrome-160-dev-1120 | 预发布渠道 |
| 142 | 11-20 20:00 | 积累 | cloudflare-blog | How Cloudflare WAF helps protect against phpAfterShell and other critical PHP f… | 7906d0ee13fd | ✅ | php-security-1119 | 本轮 PHP 安全发布中唯一写明 CVE（phpAfterShell，会话处理器 RCE，CVSS 9.2）、全部修复版本和另外 16 个漏洞的条目 |
| 143 | 11-20 20:24 | 积累 | cloudflare-blog | How Cloudflare WAF protects against ruby2shell (CVE-2026-132825) | ece3cf062fed |  | ruby-security-1118 | 第三方解读 Ruby 漏洞 |
| 144 | 11-20 20:41 | 积累 | gh-changelog | GitHub Enterprise Server 3.23 release candidate | 3c2adf4b4515 |  |  | GHES 候选版本 |
| 145 | 11-20 21:49 | 积累 | gh-changelog | Security advisory permissions are now generally available | 4c9220abd833 |  |  | 权限模型小改进 |
| 146 | 11-22 00:00 | 测试 | debian-dsa | DSA-6647-1 webkit2gtk - security update | 23724b04d528 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 147 | 11-22 00:00 | 测试 | debian-dsa | DSA-6648-1 python-django - security update | ce74c6f13cbe | ✅ |  | Django 多个安全问题（权限绕过、XSS 等），Debian 已出更新 |
| 148 | 11-22 00:00 | 测试 | debian-dsa | DSA-6649-1 anope - security update | 38ab62f2b4f5 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 149 | 11-22 00:00 | 测试 | debian-dsa | DSA-6650-1 krb5 - security update | 434361606ec7 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 150 | 11-22 00:00 | 测试 | debian-dsa | DSA-6651-1 libeot - security update | b15e5adac64d |  |  | 发行版安全更新，不在工作区技术栈内 |
| 151 | 11-22 00:00 | 测试 | debian-dsa | DSA-6652-1 linux - security update | fc0769018485 | ✅ |  | Debian 内核安全更新，可致提权 |
| 152 | 11-22 00:00 | 测试 | postgres | Nordic PGDay 2027 - Call for Papers & Sponsors! | 5327034f66f7 |  |  | 生态工具或社区公告 |
| 153 | 11-22 11:02 | 测试 | pnpm-releases | get-pnpm@0.1.0 | 4f76ab839a6d |  |  | 安装器或 registry 的预发布版本 |
| 154 | 11-22 13:22 | 测试 | pnpm-releases | pnpm 12.23 | 6916753263b1 | ✅ | pnpm-1122 | pnpm 12.23：不再从配置文件读 otp、凭据只走 HTTPS（安全修复），并移除 platform variants（破坏性变更） |
| 155 | 11-22 13:32 | 测试 | pnpm-releases | pnpr 0.1.0-alpha.22 | 667755fcf5c5 |  | pnpm-1122 | registry 预发布版本，同步移除 platform variants |
| 156 | 11-22 13:58 | 测试 | pnpm-releases | pnpm 11.29 | b42212ebf766 |  | pnpm-1122 | pnpm 11.x 的同一批变更（平行版本） |
| 157 | 11-22 21:00 | 测试 | nginx | nginx-1.30.8 stable and nginx-1.31.10 mainline versions have been released, wit… | ae34b0bf801e | ✅ |  | nginx 又一个安全版本（ssl_early_data 导致 CPU 耗尽，CVE-2026-132779），接续 11-18 的安全发布 |
| 158 | 11-22 22:57 | 测试 | kernel | 7.4-rc4: mainline | ac6f1fa8a9cd |  |  | 平行版本，正文只有版本号 |
| 159 | 11-23 00:00 | 测试 | rust-inside | Rust All Hands 2027 | 08d88fd48fee |  |  | 社区动态 |
| 160 | 11-23 00:00 | 测试 | debian-dsa | DSA-6653-1 chromium - security update | f2d3b20b5a2f |  | chrome-158-stable-1123 | Debian 跟进 Chrome 稳定版的修复，转述 |
| 161 | 11-23 00:00 | 测试 | debian-dsa | DSA-6654-1 mediawiki - security update | 471c97f163f8 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 162 | 11-23 00:00 | 测试 | postgres | PGConf.dev 2027 Call for Proposals is Open | fbc3dc3f6495 |  |  | 生态工具或社区公告 |
| 163 | 11-23 06:58 | 测试 | curl-releases | rc-8_24_0-2 | 703dd494bbed |  |  | curl 候选版本标签，无正文 |
| 164 | 11-23 07:08 | 测试 | kernel | 5.10.275: longterm | 26a9b5f31d5c |  | kernel-1123 | 平行版本，正文只有版本号 |
| 165 | 11-23 07:13 | 测试 | kernel | 5.15.226: longterm | 634efdb2a26a |  | kernel-1123 | 平行版本，正文只有版本号 |
| 166 | 11-23 07:22 | 测试 | kernel | 6.1.193: longterm | de648bd95c2f |  | kernel-1123 | 平行版本，正文只有版本号 |
| 167 | 11-23 07:27 | 测试 | kernel | 6.6.163: longterm | fdd364abc2ad |  | kernel-1123 | 平行版本，正文只有版本号 |
| 168 | 11-23 07:33 | 测试 | kernel | 6.12.119: longterm | b9c11738089e |  | kernel-1123 | 平行版本，正文只有版本号 |
| 169 | 11-23 07:38 | 测试 | kernel | 6.18.65: longterm | 9e81db171790 |  | kernel-1123 | 平行版本，正文只有版本号 |
| 170 | 11-23 07:45 | 测试 | kernel | 7.3.6: stable | 44220c2510c1 |  | kernel-1123 | 平行版本，正文只有版本号 |
| 171 | 11-23 10:29 | 测试 | gh-changelog | Usage reports will include a user ID column starting December 1 | 65018e5beca5 | ✅ |  | 12-01 起用量报告插入 user_id 列，按列位置读取的脚本会错位 |
| 172 | 11-23 12:00 | 测试 | cisa | CISA Adds Two Known Exploited Vulnerabilities to Catalog | 3fe496cbedb3 |  |  | KEV 例行增补，未涉及工作区技术栈 |
| 173 | 11-23 14:00 | 测试 | cloudflare-blog | Probing DNS at Cloudflare | f631dad55c95 |  |  | 厂商博客 / 营销 |
| 174 | 11-23 15:28 | 测试 | gh-changelog | Code coverage uploads now flag invalid report formats | ed4598882e58 | ✅ |  | 上传非 Cobertura 格式的覆盖率报告，现在会让 CI 步骤直接失败 |
| 175 | 11-23 16:00 | 测试 | k8s-blog | Kubernetes v1.38 Sneak Peek | 4b964dd161fd | ✅ |  | Kubernetes v1.38 计划中的弃用与移除 |
| 176 | 11-23 18:32 | 测试 | gh-changelog | Secret scanning reduces false positives for Slack | 074a1a017fdc |  |  | 检测器误报调整 |
| 177 | 11-23 18:58 | 测试 | chrome-releases | Chrome Stable for iOS Update | bb4952c70a12 |  | chrome-158-stable-1123 | 同一轮稳定版的平行平台 |
| 178 | 11-23 19:00 | 测试 | hashicorp | Terraform introduces tfpolicy support for Stacks, SCIM support, and more | 7c38418784db |  |  | 厂商博客 / 营销 |
| 179 | 11-23 20:37 | 测试 | gh-changelog | Issue statuses and repository boards are in public preview | c0e6f011cf4f |  |  | 平台功能更新或产品宣传 |
| 180 | 11-23 20:52 | 测试 | chrome-releases | Extended Stable Update for Desktop | d6b2a3296a4b |  | chrome-158-stable-1123 | 同一轮的 Extended Stable |
| 181 | 11-23 20:52 | 测试 | chrome-releases | Stable Channel Update for Desktop | 761d03a218b9 | ✅ | chrome-158-stable-1123 | Chrome 158 稳定版更新，修复 Critical 漏洞 CVE-2026-134401 |
| 182 | 11-23 22:09 | 测试 | chrome-releases | Chrome for Android Update | 56f1d01a6707 |  | chrome-158-stable-1123 | 同一轮稳定版的平行平台 |
| 183 | 11-24 00:00 | 测试 | gitlab-blog | GitLab Dedicated: A go-live guide | 7dfdfc5afd78 |  |  | 厂商博客 / 营销 |
| 184 | 11-24 00:00 | 测试 | debian-dsa | DSA-6655-1 flatpak - security update | ce54478a7838 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 185 | 11-24 00:00 | 测试 | debian-dsa | DSA-6657-1 libzstd - security update | 926185e11440 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 186 | 11-24 00:00 | 测试 | postgres | Announcing the first Distributed E-Maj version. | 5b08495f59b6 |  |  | 生态工具或社区公告 |
| 187 | 11-24 02:54 | 测试 | chrome-releases | Stable Channel Update for ChromeOS / ChromeOS Flex | 0f14c2e951e8 |  | chrome-158-stable-1123 | 同一轮稳定版的平行平台 |
| 188 | 11-24 04:00 | 测试 | snyk | Evo Agentic Development Security and Evo Dependency Firewall Inside NVIDIA Open… | 64b4d8dacee4 |  |  | 厂商博客 / 营销 |
| 189 | 11-24 12:00 | 测试 | cisa | CISA Adds Three Known Exploited Vulnerabilities to Catalog | 7b07ecdcf394 |  |  | KEV 例行增补，未涉及工作区技术栈 |
| 190 | 11-24 12:00 | 测试 | cisa | AutomationDirect C-More EA9 Programming Software | 5ad32fa4a03e |  |  | 工控公告，与工作区技术栈无关 |
| 191 | 11-24 12:00 | 测试 | cisa | Schneider Electric EcoStruxure Power Build Rapsody software | c810a710875c |  |  | 工控公告，与工作区技术栈无关 |
| 192 | 11-24 12:00 | 测试 | cisa | Danfoss AK-SM 8xxA Series | 445fe6bfc065 |  |  | 工控公告，与工作区技术栈无关 |
| 193 | 11-24 14:28 | 测试 | chrome-releases | Chrome Beta for Android Update | e53de8efef7a |  | chrome-159-beta-1124 | 预发布渠道 |
| 194 | 11-24 16:00 | 测试 | gh-blog | These are the gifts developers will actually want | 91665d37c629 |  |  | 厂商博客 / 营销 |
| 195 | 11-24 16:30 | 测试 | openssf | Just Launched: Finding and Fixing Vulnerabilities Using AI (LFD126) | 76914c62fdc4 |  |  | 社区动态 |
| 196 | 11-24 16:40 | 测试 | gh-changelog | More predictable notifications on GitHub.com | 370614ada6b9 |  |  | 平台功能更新或产品宣传 |
| 197 | 11-24 18:12 | 测试 | chrome-releases | Chrome for Android Update | 301dc5fa5dad |  | chrome-159-early-stable-1124 | 早期稳定版，小比例推送 |
| 198 | 11-24 18:28 | 测试 | chrome-releases | Chrome Beta for Desktop Update | db8b691ed3d4 |  | chrome-159-beta-1124 | 预发布渠道 |
| 199 | 11-24 18:36 | 测试 | chrome-releases | Early Stable Update for Desktop | c5202f4d5f47 |  | chrome-159-early-stable-1124 | 早期稳定版，小比例推送 |
| 200 | 11-24 19:38 | 测试 | openssf | Establishing the OpenSSF Japan Working Group: Connecting Japan with the Global … | 6fde35243a9d |  |  | 社区动态 |
| 201 | 11-25 00:00 | 测试 | gitlab-blog | Take on complex coding changes with Gemini 4 Neon on GitLab | c7a7d5a7cba1 |  | gemini-4-neon | 厂商博客 / 营销 |
| 202 | 11-25 00:00 | 测试 | debian-dsa | DSA-6656-1 runc - security update | c8dc861c8851 | ✅ |  | runc 漏洞可致容器逃逸 |
| 203 | 11-25 00:00 | 测试 | debian-dsa | DSA-6658-1 request-tracker5 - security update | 4ac6320711ca |  |  | 发行版安全更新，不在工作区技术栈内 |
| 204 | 11-25 00:00 | 测试 | debian-dsa | DSA-6659-1 exim4 - security update | 5a591e1b7bfd |  |  | 发行版安全更新，不在工作区技术栈内 |
| 205 | 11-25 00:00 | 测试 | debian-dsa | DSA-6660-1 roundcube - security update | fe81f5b97f02 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 206 | 11-25 00:00 | 测试 | debian-dsa | DSA-6661-1 shadow - security update | c31d5d775326 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 207 | 11-25 00:00 | 测试 | debian-dsa | DSA-6662-1 firefox-esr - security update | 139acdd24d65 |  | debian-mozilla-1125 | 发行版安全更新，不在工作区技术栈内 |
| 208 | 11-25 00:00 | 测试 | debian-dsa | DSA-6663-1 thunderbird - security update | 26ec5ff8d8d7 |  | debian-mozilla-1125 | 发行版安全更新，不在工作区技术栈内 |
| 209 | 11-25 05:13 | 测试 | vite-releases | v8.4.0-beta.2 | 5253d6afe8b3 |  | vite-8.4 | beta 版，特性已并入 8.4.0 |
| 210 | 11-25 11:18 | 测试 | php-news | Laracon EU 2027 | c30fcc976172 |  |  | 社区活动 |
| 211 | 11-25 12:00 | 测试 | cisa | CISA Adds 10 Known Exploited Vulnerabilities to Catalog | 8e8067500183 |  |  | KEV 例行增补，未涉及工作区技术栈 |
| 212 | 11-25 12:00 | 测试 | jenkins-sec | Jenkins Security Advisory 2026-11-25 | 00a0c61fd178 | ✅ |  | Jenkins 安全公告，涉及 Script Security、Pipeline: Groovy 等核心插件 |
| 213 | 11-25 14:00 | 测试 | cloudflare-blog | Introducing Search for Agents | 050205072b64 |  |  | 厂商博客 / 营销 |
| 214 | 11-25 14:55 | 测试 | k8s-releases | v1.37.3 | e4e0e52b9e1e | ✅ | k8s-patch-1125 | Kubernetes 当前主线的补丁版本 v1.37.3 |
| 215 | 11-25 14:57 | 测试 | k8s-releases | v1.36.7 | e24585fa89ae |  | k8s-patch-1125 | 平行补丁版本，正文只有链接 |
| 216 | 11-25 14:57 | 测试 | k8s-releases | v1.35.11 | a7401fc6eaa5 |  | k8s-patch-1125 | 平行补丁版本，正文只有链接 |
| 217 | 11-25 15:00 | 测试 | gh-blog | How to choose the next safe step in application modernization | 6493b7936e82 |  |  | 厂商博客 / 营销 |
| 218 | 11-25 16:00 | 测试 | gh-blog | Art of play in the age of AI | 6bedccbd981e |  |  | 厂商博客 / 营销 |
| 219 | 11-25 16:57 | 测试 | docker-blog | Prove your AI agent guardrails work | a7de65703921 |  |  | 厂商博客 / 营销 |
| 220 | 11-25 22:18 | 测试 | gh-changelog | Copilot code review billing will default to the organization | e85747d4a6e0 | ✅ |  | 12-30 起未做选择的 Copilot code review 费用默认记到组织 |
| 221 | 11-26 00:00 | 测试 | postgres | Code of Conduct Committee Seeking New Volunteers | 9480c9e6ea10 |  |  | 生态工具或社区公告 |
| 222 | 11-26 10:29 | 测试 | node-releases | 2026-11-26, Version 27.0.0-alpha.0.2.0 (Alpha), @aduh95 | 9790250e0b91 | ✅ | node-27-alpha-0.2 | Node.js 27 第二个 alpha，弃用 util.TextDecoder / util.TextEncoder |
| 223 | 11-26 10:30 | 测试 | node-blog | Node.js 27.0.0-alpha.0.2.0 (Alpha) | 4561eaf2752d |  | node-27-alpha-0.2 | 博客转发，正文为空 |
| 224 | 11-26 10:59 | 测试 | vite-releases | create-vite@9.4.0 | 71c5d628cc22 |  |  | 脚手架小版本 |
| 225 | 11-26 11:05 | 测试 | vite-releases | v8.4.0 | f15fab51d857 | ✅ | vite-8.4 | Vite 8.4.0 正式版，新增 server.fs.strict: 'extended' 等 |
| 226 | 11-26 14:31 | 测试 | pnpm-releases | pnpm 12.24 | 7c23f18075e5 | ✅ |  | pnpm 12.24 安全修复：tarball 按 npm 的方式读取，否则拒绝；approve 不再授予全部权限 |
| 227 | 11-26 17:04 | 测试 | openjdk | jdk-28+26 | 24be4ea599b2 |  |  | 构建标签，无正文 |
| 228 | 11-27 00:00 | 测试 | rust-blog | Announcing Rust 1.100.1 | 5f97d45ba98f | ✅ |  | Rust 1.100.1 点版本，修复 Iterator 推断回归 |
| 229 | 11-27 00:00 | 测试 | debian-dsa | DSA-6664-1 dnsdist - security update | 9885d34a1090 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 230 | 11-27 00:00 | 测试 | debian-dsa | DSA-6665-1 ironic - security update | 2611b8996590 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 231 | 11-27 00:00 | 测试 | debian-dsa | DSA-6666-1 postfixadmin - security update | faa2eff665c3 |  |  | 发行版安全更新，不在工作区技术栈内 |
| 232 | 11-27 00:00 | 测试 | debian-dsa | DSA-6667-1 chromium - security update | 7f9681e03f69 |  |  | Debian 跟进 Chrome 修复，转述 |
| 233 | 11-27 00:00 | 测试 | rails | credentials:keys, bulk Action Text, and more! | 8f40d7111f96 |  |  | Rails 每周更新，新增 credentials:keys 等小功能 |
| 234 | 11-27 12:00 | 测试 | cisa | CISA Adds Three Known Exploited Vulnerabilities to Catalog | fe1d92b1f96b |  |  | KEV 例行增补，未涉及工作区技术栈 |
| 235 | 11-27 13:24 | 测试 | docker-compose | v5.8.1 | bf777f0331e9 |  |  | 补丁版本，例行修复 |
| 236 | 11-27 15:48 | 测试 | kernel | next-20261127: linux-next | a7acaa257aa3 |  |  | 平行版本，正文只有版本号 |
| 237 | 11-27 18:52 | 测试 | chrome-releases | Long Term Support Channel Update for ChromeOS | c887db0e28a9 |  |  | ChromeOS LTS 渠道 |
