# 交付报告：两个内网包库的共用只读 npm registry（+ 原 HTTP/2 回源 API 保持可用）

日期：2026-12-07　分支：`main`（工作区改动，未提交——用户未要求 commit）

本次任务是在既有「HTTP/2 双库只读回源代理」基线（`src/origin.js` + `src/proxy.js` +
`src/pool.js`）之上，新增一个**构建机只需配置一个地址**的共用只读 npm registry，并保证
原取件 API 与既有三大场景不受影响。所有关键流程均在本沙箱用真实进程 + 真实 npm 试跑通过。

## 1. 任务要求与交付对应

| 要求 | 落地位置 | 实测 |
| --- | --- | --- |
| 给两个内网包库加共用只读 npm registry，构建机只配一个地址 | 新模块 `src/registry.js`，挂在既有前端同一端口的 `/registry` 前缀；Compose 宿主机地址 `https://127.0.0.1:18080/registry/`，网络内 `https://proxy:8080/registry/`；`.npmrc` 只需 `registry=.../registry/` | ✅ 真实 `npm install` 5 个跨两库包成功 |
| 索引读取两库 `manifest.json`，只列其中 `.tgz` | `createRegistryRouter.buildIndex()` 经原回源池拉取 `a/b` 的 `/files/manifest.json`；`aggregateIndex()` 用 `file.endsWith('.tgz')` 过滤，`readme.txt` 等不进索引 | ✅ 索引 `tgzEntries a=7 b=4`，非 tgz 被排除（单测 + 线上断言） |
| 支持无作用域包精确版本安装，单包 ≤ 8 MiB | npm packument/version 路由 + `npm install <pkg>@<ver>` 实测；`REGISTRY_MAX_PACKAGE_BYTES=8388608`，交付前缓冲并按 content-length/字节数双保险，超限 413 | ✅ 精确版本安装 + 标记核对；`oversize-pkg` tgz 8,457,013 B（>8 MiB）→ 413 |
| 同名同版且 SHA-256 相同合为一条 | 按 `name@version` 分组、摘要集合去重；相同则生成 `merged:true` 单条，`repos/sources` 保留两库来源，链接绑定确定性 canonical 源（仓库顺序 a 先于 b） | ✅ `common-utils@1.0.0` 两库 tgz 字节相同（`16c36997…`），索引 1 条 merged |
| 摘要不同则该版移出可装列表，索引回包列冲突库和摘要，其他版本照常 | 摘要集合 >1 → `conflicts[]`（每库 repo/file/sha256），不进 `installable`/packument.versions/dist-tags；冲突版本路由 404 带明细 | ✅ `conflict-pkg@1.0.0` 冲突（a=`ed66face…` b=`526b20b0…`）；`@2.0.0` 可装且 npm 成功；`npm i conflict-pkg@1.0.0` → ETARGET |
| 任一清单无法读取或解析就报源站不可用 | `parseManifestDocument`/取件失败统一抛 `SourceUnavailableError(503)`，路由回 `{error:'source_unavailable', reason, details}`；索引每次请求实时重建（不缓存） | ✅ 坏 JSON → 503 `manifest_parse_failed`（repo=b）；改名缺失 → 503 `manifest_read_failed`（originStatus=404）；恢复 → 200 |
| 索引 tarball 链接绑定包库和摘要 | 链接形态 `/registry/tarball/<repo:a\|b>/<64hex-sha256>/<file>.tgz`（packument 与 index 均输出绝对 URL）；`matchPinnedTarballPath` 解析 + 严格校验 | ✅ 所有可装项链接正则与摘要一致；篡改摘要 → 409；坏形状 → 400 |
| 源站换包后旧链接只能交付原摘要相符的包，取不到明确报错 | tarball 处理：经回源池取**当前**文件 → 算 SHA-256 与链接 pin 比对；不符 **409 PINNED_DIGEST_MISMATCH**（回带 pinned/actual）；文件没了 404；源站故障 502；超限 413；匹配才 200 并回 `x-registry-verified-sha256` | ✅ 换包 D1→D2 后旧链接 409（响应体精确给出 `648a5ebe…` vs `5b09b6f7…`）；新 D2 链接 200 且装到 V2；恢复后旧链接复原 200 |
| 原取件 API 照常使用 | 未改 `/api/v1/pull/...`、`/pull/...`、池管理路由语义；registry 复用同一 `ConnectionPool` 与 `attemptOrigin` 路径（新增 `fetchOriginBuffer` 仅做有界缓冲）；前端仅加 `allowHTTP1:true` | ✅ 基线 harness 重跑 **selftest 68/68、demo 15/15**；registry 套件中 also 断言 pull 200 + 哈希一致 |
| Docker Compose 启动 + API 请求与 npm 安装演示，能试出三场景 | `docker-compose.yml` 增 `./data:/app/data`（origin 只读）与 `registry-tester`/`registry-demo` 两个 profile 一次性服务；`Dockerfile` 加 `curl`；`scripts/registry-demo.sh`（41 项核对）、`scripts/registry-selftest.mjs`（67 断言） | ⚠️ 配置已用真实 YAML 解析校验、引用文件/命令全部存在；**本沙箱无 docker 二进制，Compose 运行时未在此执行**（见第 5 节）；等价源码路径已在本地完整试跑 |
| 交付前核对改动并试跑关键流程，写明功能/结果/待完成 | 全量 `node --check`/`bash -n`、两套 harness 实跑、本报告与 README 更新 | ✅ 见第 3、4 节 |

## 2. 做成的功能（实现清单）

### 2.1 新增 `src/registry.js`（约 650 行，零依赖）
- **纯核心可单测**：`parseManifestDocument()`（JSON/结构校验，失败抛 `SourceUnavailableError`）、
  `aggregateIndex()`（tgz 过滤、无作用域名校验、`name@version` 分组、同摘要合并、异摘要冲突、
  版本排序、确定性 canonical 源=a）、`indexByName()`、`buildPackument()`（npm packument，
  冲突版本不入 `versions`，扩展字段 `x-conflicts`/`x-registry`）、`versionDoc()`、
  `matchPinnedTarballPath()`、`compareVersions()`、`sha256Hex()`。
- **路由工厂 `createRegistryRouter({fetchOriginBuffer, log, maxPackageBytes})`**：
  `/registry/-/ping`、`GET /registry/index`、`POST /registry/admin/reindex`、
  `GET /registry/<name>`、`GET /registry/<name>/<version>`、
  `GET /registry/tarball/...`；统一 JSON 错误体；503/409/404/413/400/502 语义齐备；
  索引**每次请求重建**（读两库 manifest），保证清单故障/换包即时可见、fail-closed。
- 固定 tarball 交付：仓库白名单、文件名严格 `^[A-Za-z0-9._-]+\.tgz$`、encoded 段解码后
  校验防穿越；先看 `content-length` 超 8 MiB 即排空并 413（不缓冲大 body），否则有界收集后
  哈希比对；成功响应带 `x-registry-repo / x-registry-pinned-sha256 /
  x-registry-verified-sha256 / cache-control: no-store`。

### 2.2 `src/proxy.js` 集成（对基线最小侵入）
- 前端 `http2.createSecureServer` 增加 **`allowHTTP1: true`**：同一 TLS 端口同时服务
  HTTP/2（既有 curl/selftest/回源）与 HTTP/1.1（真实 npm 经 Node HTTP/1.1 栈）。
  实现前用独立探针验证了 npm 10.9.9 可对该服务器 `npm install` 成功。
- 新增 `collectBounded()` 与 `fetchOriginBuffer(repo,file,{maxBytes})`：复用既有
  `attemptOrigin()`（同一连接池、TLS 严格校验、槽位释放），返回 `{status,headers,body,
  tooLarge,contentLength}`；registry 的 manifest 与 tarball 全部经此回源。
- `handleRequest` 在池管理路由后挂载 `/registry` 前缀（路由器对整个前缀负责，调用后
  无条件 return，避免与末尾 404 双重写头）；`/api/v1` 索引补充 registry 端点与
  `npmRegistry.baseUrl`。原有 pull/池/421 代码路径未改。
- `src/config.js` 增 `registryMaxPackageBytes`（env `REGISTRY_MAX_PACKAGE_BYTES`，
  默认 8 MiB）。

### 2.3 夹具与演示脚本
- `scripts/fixture-util.mjs`：抽出与原生成器**逐字一致**的确定性 ustar+gzip 写入器、
  LCG blob、`packageTar()`；`gen-fixtures.mjs` 改为复用它（原 4 个包字节/哈希保持不变：
  alpha-core `b4f245b7…`、alpha-fat `bdf99509…`、beta-pkg `34138ccc…`、
  lib-vector `b68f6b56…`），并新增：
  - `common-utils@1.0.0` 两库**同一 Buffer 写两份**（同摘要合并样本）；
  - `conflict-pkg@1.0.0` 两库不同内容（冲突样本）+ `conflict-pkg@2.0.0`（可装的其他版本）；
  - `rotate-pkg@1.0.0`（换包靶子，V1 标记）；
  - `oversize-pkg@1.0.0`（tgz 8,457,013 B，超 8 MiB）。
- `scripts/replace-package.mjs`：确定性重建 rotate 的 V2 tgz（新标记/新摘要）、覆盖同名文件、
  更新该库 `manifest.json` 的 sha256 与 `checksums.txt`；支持 `--json`、`--repo/--name/
  --version/--data-dir`，供主机或 `docker compose exec` 使用。
- `scripts/registry-selftest.mjs`（456 行，**67 项断言**）：0 节纯函数合成用例 17 项；
  1 节线上索引 18 项；2 节 packument/版本 9 项；3 节固定链接/校验/上限 10 项；
  4 节原 API 共存 3 项；5 节**真实 npm**（spawn  npm + 临时项目 `.npmrc`/独立 cache/CA）
  7 项；6 节 `REGISTRY_FAULT_FS=1` 下损坏/改名 manifest 的 503 与恢复 4 项。
- `scripts/registry-demo.sh`（404 行，**41 条 PASS / 0 FAIL**）：面向人的中文演示，
  内置 node 索引检查器与 shell 核对；自动探测 18080/8080、CA 不匹配时自动回退 `-k`
  并提示取镜像 CA；npm 项目在独立目录执行（修复了首版 cwd 问题，见 4.3）；换包流程
  自带夹具重置与恢复；清单故障阶段带备份与 EXIT trap。
- `scripts/run-registry-local.sh`：无 Docker 一键 harness（生成证书/夹具 → 起 origin:8443
  + proxy:8080（`PROXY_HOST_MAP` 缝、池 cap 2/流 1）→ 跑 registry-selftest（开 FS 故障）
  → 跑 registry-demo → 清理），日志在 `test-output/registry-local/`。
- `package.json` 增 `registry:selftest/registry:demo/registry:local`、
  `replace-package`、`compose:registry-test/compose:registry-demo`；版本 1.1.0，
  依赖仍为 `{}`（零运行时依赖）。
- `Dockerfile` 镜像加装 `curl`（compose 内 registry-demo 用），chmod 覆盖两个新 sh。
- `docker-compose.yml`：origin 增 `./data:/app/data:ro` 绑定挂载（换包/故障演示从主机
  注入，origin 自身只读）；新增 `registry-tester`（profile `test`，容器内跑 67 断言含 npm）
  与 `registry-demo`（profile `demo`，挂 `./data:/app/data` rw 跑演示脚本）；头部注释更新。
- `README.md` 新增「共享只读 npm registry」整章（配置、路由表、索引规则、夹具表、
  复现命令、手工 API），并更新本地 harness、环境变量表、目录结构、测试章节。

## 3. 实测环境与方法

- 沙箱：Linux 容器；`node v22.23.4`（`/usr/local/bin/node` 官方构建）、`npm 10.9.9`、
  `curl 7.88.1`（带 nghttp2）、`openssl 3.0.22`、`jq`、`tar`、`sha256sum`；
  **无 docker/podman、无 sudo、无 fuser**；磁盘充足。
- 静态核对：`for f in src/*.js scripts/*.mjs; do node --check` → 11 个 JS 全部 OK；
  5 个 `scripts/*.sh` `bash -n` 全部 OK；`package.json` JSON 合法；
  `docker-compose.yml` 用临时目录 `npm i yaml@2`（/tmp，不在仓库内）真实解析，
  5 个服务（origin/proxy/tester/registry-tester/registry-demo）、端口、profile、卷、
  网络结构与预期一致。
- 端到端路径与 Compose 相同的源码：harness 以 `PROXY_HOST_MAP='repo-a.internal=127.0.0.1,…'`
  把两域映射到本机（与基线同一测试缝；Compose 走 Docker 内嵌 DNS 别名），TLS 用仓库
  `certs/ca.pem` 严格校验；registry 的 manifest/tarball 全部经 proxy→连接池→origin
  的真实 HTTP/2 回源链路；npm 以 HTTP/1.1 over TLS + `cafile` 真实安装。

## 4. 实测结果（本会话最终一轮，全绿）

### 4.1 新增 registry harness（`bash scripts/run-registry-local.sh`，退出码 0）

- `test-output/registry-local/registry-selftest.log`：
  **`[registry-selftest] RESULT: 67 passed, 0 failed`**，进程退出 0。
  - 纯逻辑 17 项：跨库同摘要合并、异摘要冲突、非 tgz 过滤、scoped 忽略、
    packument 省略冲突版本、坏 JSON 抛 503 错误、固定链接解析/穿越解码等。
  - 线上索引：`counts={sources:2, tgzEntries:11, installableVersions:8,
    mergedEntries:1, conflictedVersions:1}`；a=7/b=4；common-utils 两库磁盘摘要均为
    `16c369975f758e5d3484a661011747d828fce5e8b69ddc09eee7783e45214f1e` 且与索引一致；
    冲突两摘要与磁盘逐字节对应。
  - 固定链接：alpha-core 下载 200 且 SHA=`b4f245b7…ff5c18`（与基线夹具一致）；
    篡改 pin 摘要 → **409 PINNED_DIGEST_MISMATCH**（`pinnedSha256=错值,
    actualSha256=b4f245b7…`）；非 hex 形状 → 400；未知 repo → 400；`.txt` 链接 → 400；
    不存在文件 → 404 PINNED_ARTIFACT_NOT_FOUND；oversize → **413 PACKAGE_EXCEEDS_8MIB**
    且响应体 <2 KiB（未缓冲 8 MB 体）。
  - 真实 npm：临时项目内 `npm install alpha-core@1.2.0 beta-pkg@2.3.1 lib-vector@0.9.0
    common-utils@1.0.0 conflict-pkg@2.0.0` 退出 0，5 个包的入口文件标记全部核对到
    （alpha-core/index.js、beta-pkg/lib.js、lib-vector/vector.js、common-utils/index.js、
    conflict-pkg/index.js），`package-lock.json` 含 `/registry/tarball/` 链接；
    `npm install conflict-pkg@1.0.0` 非 0 且日志含
    `npm error code ETARGET / npm error notarget No matching version found for
    conflict-pkg@1.0.0.`。
  - FS 故障段（harness 置 `REGISTRY_FAULT_FS=1`）：坏 manifest → 503
    `manifest_parse_failed`（details.repo=b，parseError 定位 JSON 位置）；改名移走 →
    503 `manifest_read_failed`（originStatus=404）；恢复 → 200；finally 保证清单还原。
- `test-output/registry-local/registry-demo.log`：**41 条 `PASS:`、0 条 `FAIL:`**，
  末尾 `# REGISTRY DEMO OK: 正常安装 / 同版冲突 / 换包旧链接 / 清单故障 全部核对通过`，
  脚本退出 0；harness 汇总 `selftest rc=0, demo rc=0 / ALL REGISTRY CHECKS PASSED`。
- 换包链路铁证（demo 产物 `test-output/registry-demo/`）：
  - 换前 D1 链接 `…/tarball/a/648a5ebeb89aa0e499b7446b35ef6177e32dbc7c04142dc68660f7ed7c34cfa9/
    rotate-pkg-1.0.0.tgz` → 200，下载摘要等于 D1，tar 内标记
    `ROTATE-PKG-V1-ORIGINAL-MARKER-D1`。
  - `replace-package.mjs --json` 输出 `oldSha256=648a5ebe…cfa9`、
    `newSha256=5b09b6f7fc18f2e3469eabcafbfeafd729e1c328bb882e6567ba0df62721fa98`。
  - 换后**旧 D1 链接 → HTTP 409**，响应体：
    `code=PINNED_DIGEST_MISMATCH, pinnedSha256=648a5ebe…, actualSha256=5b09b6f7…,
    repo=a, file=rotate-pkg-1.0.0.tgz`，并附中文说明与换新链接提示（未交付新字节）。
  - 新 D2 链接 → 200、摘要 `5b09b6f7…`、tar 内 V2 标记；`npm install rotate-pkg@1.0.0`
    成功且安装的 `node_modules/rotate-pkg/index.js` 含 V2 标记。
  - 重新 `gen-fixtures` 恢复后，旧 D1 链接再次 200 且摘要复原 `648a5ebe…`。
  - 清单故障段产物 `manifest-bad-json.json` / `manifest-missing.json` 分别为
    503 parse/read 错误体。
- 进程与端口：harness EXIT 后 trap 清理 origin/proxy，复查 8080/8443 无监听、
  无残留 `node src/*.js`；`/workspace` 下无误建 `node_modules`/`package-lock.json`。

### 4.2 基线回归（证明原取件 API 与 HTTP/2 场景未被破坏）

- `bash scripts/run-local-selftest.sh`（含 250ms 延迟、池 cap 2/流 1 的 Compose 同配）
  退出 0：`test-output/selftest.log` → **`[selftest] RESULT: 68 passed, 0 failed`**；
  `test-output/demo.log` → **15 项 `PASS`** 且 `# DEMO OK: 跨域名复用 / 连接繁忙 /
  421 重试与避让 全部核对通过`；harness 汇总 `selftest rc=0, demo rc=0 / ALL CHECKS PASSED`。
- 本次改动仅在前端加 `allowHTTP1` 与 `/registry` 前缀路由；基线断言全部针对 h2 客户端与
  `/api/v1/pull`，结果与基线报告一致（跨域同 connId/0 握手、4 并发峰值 2、
  `[421,200]` 专用重试与避让、校验和、错误处理）。

### 4.3 试跑中发现并修复的问题（均由真实跑流程暴露）

1. **registry 路由一度「响应已发但代理继续落到 404」**：`sendJson` 未返回真值，
   路由器 `return sendJson(...)` 使 `handled` 为 falsy，proxy 继续走到末尾 404 二次写头，
   h2 客户端收到 `NGHTTP2_INTERNAL_ERROR`。修复：`sendJson` 返回 `true`，且 proxy 对
   `/registry` 前缀 `await router(...); return;` 无条件收口。修复后 67/67。
2. **失败的强制重建曾保留旧缓存**：首版索引带 2s TTL 缓存，清单故障时 POST 强制重建
   失败后，紧接的 GET 命中旧索引返回 200。按「清单故障必须立即报源站不可用」的要求，
   移除缓存，索引每次请求实时读两 manifest（清单仅 1 KB 级，演示规模无压力）。
3. **demo 首版 npm 在错误目录执行**：`npm_project` 写了项目 `.npmrc/package.json` 却未
   `cd`，npm 装到了仓库根（产生 `/workspace/node_modules`、改写根 `package.json`、
   `package-lock.json`）。改为子 shell `( cd "$dir" && npm install … )`，清理了误建产物，
   并把根 `package.json` 重写为不含 dependencies 的最终版本；复跑后 npm 全部落在
   `test-output/registry-demo/npm-*/`。
4. **`replace.json` 含人类日志前缀**导致 `JSON.parse` 取 `newSha256` 为空；给
   `replace-package.mjs` 增加 `--json` 仅输出 JSON，demo 改用之。
5. selftest 初版按 `index.js` 核对 beta-pkg/lib-vector（其入口分别是 `lib.js`/`vector.js`），
   改为按包指定入口文件后全过（产品安装本身一直成功）。

## 5. 待完成项 / 限制（如实说明）

1. **Docker Compose 运行时路径未在本沙箱执行**：环境无 `docker`/`docker compose`/
   podman 且无 root/sudo（与基线报告同一限制）。已完成的替代验证：
   - `docker-compose.yml` 经 `yaml@2` 真实解析，5 个服务、端口 `18080/18443`、
     profile（`test`/`demo`）、`./data` 卷、depends_on/healthcheck/网络别名结构正确；
   - Dockerfile 引用的 `scripts/registry-*.sh/.mjs`、`src/registry.js`、
     `scripts/fixture-util.mjs` 均存在且语法通过；新增 `curl` 安装与 chmod 步骤与
     node:22-bookworm-slim 兼容；
   - registry 全部行为在**同一套 `src/` 源码**上经本地 harness 实跑（真实 TLS、真实
     HTTP/2 回源池、真实 npm），唯一未覆盖的是「Docker 内嵌 DNS 把 `repo-a/b.internal`
     解析到 origin 容器」与「容器内 `registry-tester/registry-demo` 服务」这两段部署
     接线（标准 Compose/Docker DNS 行为，风险低）。
   - **需在有 Docker 的环境执行最终确认**：
     ```bash
     docker compose up -d --build
     ./scripts/registry-demo.sh                 # 主机访问 https://127.0.0.1:18080/registry
     docker compose run --rm registry-tester    # 容器网络内 67 断言 + npm
     docker compose run --rm registry-demo      # 容器内全流程（含数据卷换包）
     docker compose run --rm tester            # 基线 68 断言
     ```
2. **主机 CA 与镜像内 CA 可能不同**：Compose 构建时在镜像内新生成 demo CA；若主机
   `certs/ca.pem` 是早先本地 harness 生成的另一张 CA，主机版 `registry-demo.sh` 会自动
   回退 `curl -k`/`strict-ssl=false` 并打印提示；严格校验可
   `docker compose cp proxy:/app/certs/ca.pem certs/ca.pem` 后重跑，或直接用
   `docker compose run --rm registry-demo`（容器内用镜像 CA 严格校验 `proxy` SAN）。
3. **演示级加固未做**：registry 与原 API 均无认证/鉴权、限流、审计；TLS 用本地演示 CA
   （10 年），私钥不得用于真实环境；registry 目前只服务**无作用域**包（scoped 条目在
   索引 `ignored` 中记录，路由返回 400）；packument 未提供 `dist.integrity`（sha512），
   npm 侧不做元数据完整性校验，但**服务端对每个 tarball 强制 SHA-256 pin 校验**，这是
   本次防换包语义的真正执行点；如需要可在索引构建时顺带计算 sha512/sha1 填入 integrity。
4. **规模与缓存**：索引每次请求读两份 manifest（当前 11 个 tgz、清单 <2 KB），未加缓存/
   ETag；tarball 交付对 ≤8 MiB 包采用缓冲以便先验摘要再发响应（内部只读演示足够；
   更大体量应改为边流边哈希 + 预置不可变内容寻址存储）。8 MiB 为硬上限，超出即 413，
   不会缓冲超限 body。
5. **git 未提交**：按惯例用户未要求 commit，全部改动在工作区；该平台归档仓库的 git 索引
   本身呈「基线文件 staged-deleted、工作树为 untracked」的初始快照状态，本次未改动
   git 索引/HEAD。需要提交时可另行指示（提交信息将按要求附 Co-Authored-By）。
6. 可选后续：在 Docker CI 中固化 `compose up + registry-tester + registry-demo + tester`
   并归档日志；为 registry 增加 scoped 包支持与 sha512 integrity；把换包/冲突做成
   Compose 可重复的 `registry-demo` 一键脚本输出；增加 registry 请求指标与审计日志。

## 6. 复现实验命令

```bash
# 无 Docker（本报告全部实测路径，Node >= 20，仓库根目录）：
npm run registry:local     # 67 断言 + 41 演示核对，日志 test-output/registry-local/
npm run local              # 基线回归：68 断言 + 15 核对，日志 test-output/

# 有 Docker（待最终运行确认）：
docker compose up -d --build
./scripts/registry-demo.sh
docker compose run --rm registry-tester
docker compose run --rm registry-demo
docker compose run --rm tester
docker compose down -v

# 单独的 API 试请求（栈起在 8080 本地 harness 或 18080 Compose）：
curl --cacert certs/ca.pem -s https://127.0.0.1:8080/registry/index | jq '.counts,.conflicts'
curl --cacert certs/ca.pem -s https://127.0.0.1:8080/registry/conflict-pkg | jq '.versions'
```

## 7. 结论

任务列出的全部功能点均已实现并在等价源码路径上**实测通过**：一个 `/registry` 地址聚合
两库 manifest、只列 tgz、无作用域精确版本安装、8 MiB 上限、同摘要合并、异摘要冲突下架并
列示、清单故障 503、repo+摘要固定链接、换包后旧链接 409 明确拒绝/恢复后复原、原取件 API
与 HTTP/2 三大场景零回归（68+15 全绿）。唯一未在本沙箱完成的是 Docker 运行时本身
（环境无容器运行时），Compose 配置已通过 YAML/结构/引用核对，命令已备好，列为唯一待
环境确认项。
