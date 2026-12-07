# pkg-pull — 双内网包库的 HTTP/2 只读回源代理 + 共用只读 npm registry

用 Node.js（仅内置模块，**零依赖**）实现两部分能力，共用同一个 HTTPS/HTTP2 前端
（`src/proxy.js`，同一端口同时支持 HTTP/2 与 HTTP/1.1，后者供真实 `npm` 使用）：

1. **HTTP/2 只读回源 API**（基线能力，保持不变）：本地 HTTPS/HTTP2 源站模拟两个
   内网包库 `repo-a.internal` / `repo-b.internal`，连接池实现「合格连接优先复用
   → 跨域名 DNS + TLS 证书 SAN 双闸门 → 421 专用 SNI 连接重试一次 → 原连接按域名
   避让」，且**握手中 + 已建连接合计最多 2 条**。原取件 API `/api/v1/pull/...`
   与 `/pull/...` 完全照常使用（68 项断言 + 15 项演示核对仍全绿）。
2. **共用只读 npm registry（本次新增，`src/registry.js`，前缀 `/registry`）**：
   构建机只需配置**一个地址** `https://<前端>:18080/registry/`（容器网络内为
   `https://proxy:8080/registry/`）。索引实时读取两库的 `manifest.json`，只列其中
   的 `.tgz`；支持无作用域包的**精确版本安装**；单包上限 **8 MiB**；同名同版且
   SHA-256 相同的条目跨库**合为一条**；摘要不同的版本**从可装列表移除**并在索引回包
   列出冲突库与摘要（其他版本照常可装）；任一清单不可读/不可解析时索引返回
   **503 `source_unavailable`（源站不可用）**；每个 tarball 链接都**绑定包库与摘要**
   （`/registry/tarball/<repo>/<sha256>/<file>.tgz`），交付前校验字节摘要，源站换包后
   旧链接绝不会交付新包——摘要不符明确返回 **409 `PINNED_DIGEST_MISMATCH`**，文件
   消失返回 404，超限返回 413。

```
                         客户端 (curl / scripts/demo.sh / scripts/selftest.mjs)
                                          │  HTTPS + HTTP/2 (TLS, 同一 demo 证书)
                                          ▼
                     ┌──────────────────────────────────────────────┐
                     │  proxy  src/proxy.js  (:8080, HTTP/2 over TLS)│
                     │  路由 /api/v1/pull/<repo>/<file>             │
                     │  ConnectionPool (src/pool.js)                │
                     │   · 流名额计数 (remote SETTINGS 与配置取小)    │
                     │   · 全局上限 2 (connecting + ready)           │
                     │   · 跨域闸门: DNS 地址 == 远端地址            │
                     │              且已校验证书 SAN 覆盖目标域      │
                     │   · 421 → avoid(domain) + 专用 SNI 新连接重试│
                     └───────────────┬──────────────────────────────┘
                                     │  HTTPS + HTTP/2 GET (只读)
                                     │  SNI = 目标域名；可复用会话覆盖 :authority
                                     ▼
                     ┌──────────────────────────────────────────────┐
                     │  origin src/origin.js (:8443, HTTP/2 over TLS)│
                     │  单源站 + 两个 Docker DNS 别名:               │
                     │    repo-a.internal → data/repo-a             │
                     │    repo-b.internal → data/repo-b             │
                     │  一张 CA 签发、SAN 含两域的证书               │
                     │  maxConcurrentStreams=2, 可注入延迟/421       │
                     └──────────────────────────────────────────────┘
```

## 快速开始（Docker Compose，推荐）

需要 Docker + Docker Compose v2。

```bash
docker compose up -d --build      # 构建镜像并启动 origin + proxy（首次会在镜像内生成证书）
docker compose ps                 # 两个服务均应 healthy
```

代理 API 发布在宿主机 `https://127.0.0.1:18080`，源站调试端口 `https://127.0.0.1:18443`。

跑三个场景的 curl 演示（自动探测 18080/8080；没有 CA 时自动用 `-k`）：

```bash
./scripts/demo.sh
# 或指定 CA 做严格证书校验（从镜像里取出 CA）：
mkdir -p certs && docker compose cp proxy:/app/certs/ca.pem certs/ca.pem
CA_FILE=./certs/ca.pem BASE_URL=https://127.0.0.1:18080 ./scripts/demo.sh
```

运行完整断言套件（在 Compose 网络内访问 `https://proxy:8080`，证书 SAN 含
`proxy`，由镜像内 CA 严格校验）：

```bash
docker compose run --rm tester
```

查看源站/代理日志（含每条请求的 SNI、`:authority`、源站连接号、421 证据）：

```bash
docker compose logs -f origin
docker compose logs -f proxy
docker compose down -v
```

## 共享只读 npm registry（`/registry`，本次新增）

前端 `proxy` 在原有 HTTP/2 回源 API 之外，同一端口（Compose 发布 `18080`）提供
npm registry 兼容路由。**两个包库被聚合成一个地址**，构建机不再需要分别配置。

### 一条地址配置构建机

宿主机上的构建机（Compose 启动后）：

```bash
# 私有 demo CA（Compose 在镜像内生成；从容器取出）：
docker compose cp proxy:/app/certs/ca.pem certs/ca.pem
npm config set registry https://127.0.0.1:18080/registry/
npm config set cafile "$PWD/certs/ca.pem"     # 或仅演示：npm config set strict-ssl false

mkdir -p /tmp/build-demo && cd /tmp/build-demo && npm init -y
npm install alpha-core@1.2.0 common-utils@1.0.0 conflict-pkg@2.0.0
```

Compose 网络内的构建容器则用 `https://proxy:8080/registry/` +
`cafile=/app/certs/ca.pem`（证书 SAN 含 `proxy`）。也可以在项目 `.npmrc` 里写
`registry=.../registry/` 与 `cafile=...`（`scripts/registry-demo.sh` 就是这么做的）。

> 前端为 `http2.createSecureServer({ allowHTTP1: true })`：HTTP/2 客户端（curl
> `--http2`、自带 selftest、连接池回源）仍协商 h2；真实 `npm` 走 HTTP/1.1 over TLS，
> 已用本机 npm 10.9.9 实测安装成功。

### 路由与索引语义

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/registry/-/ping` | npm 风格探活 |
| GET | `/registry/index` | **聚合索引回包**：`sources`、`installable[]`、`conflicts[]`、`counts`；每条可装项含绝对 `tarball` 与 `tarballPath`（绑定 repo+sha256） |
| POST | `/registry/admin/reindex` | 立即重读两库 manifest 并重建索引（演示/换包后用） |
| GET | `/registry/<name>` | npm packument（仅无作用域包；`versions` 只含可装版本；冲突版本放在 `x-conflicts`） |
| GET | `/registry/<name>/<version>` | 版本文档；冲突版本返回 **404 `CONFLICTED_VERSION_NOT_INSTALLABLE`** 并带冲突明细 |
| GET | `/registry/tarball/<repo:a\|b>/<64位sha256>/<file>.tgz` | **摘要固定**的 tarball 交付：经原回源池从指定库取件 → 8 MiB 上限 → 校验 SHA-256 等于链接摘要 → 200 返回；不符 **409**、文件缺失 **404**、超 8 MiB **413**、源站故障 **502** |

索引规则（`src/registry.js` 的纯函数 `aggregateIndex`）：

1. 每个仓库的 `manifest.json` 都经**原回源路径**（连接池 → origin `/files/manifest.json`）
   实时读取；JSON 解析失败、结构缺 `packages`、tgz 条目字段非法、或取件非 200/传输失败，
   都会让所有 registry 元数据请求返回 **503 `source_unavailable`**（`reason` 为
   `manifest_parse_failed` / `manifest_invalid_shape` / `manifest_read_failed` /
   `manifest_fetch_failed`，`details` 指明哪个库）。
2. 只收录 `file` 以 `.tgz` 结尾且名字为合法**无作用域**包名的条目；`readme.txt` 等
   非 tgz 一律不进索引（作用域名记入 `ignored`，本 registry 不服务）。
3. 按 `name@version` 分组：所有出现的 SHA-256 相同 → 合并为一条，`merged=true`、
   `repos/sources` 列出全部来源；tarball 链接确定性地绑定**仓库顺序中的第一个来源**
   （a 先于 b）与其摘要。
4. 摘要不同 → 生成 `conflicts[]`（含每个冲突库的 `repo/label/domain/file/sha256` 与
   `distinctSha256`），该版本**不进 `installable`、不进 packument.versions、不进
   dist-tags**；同名的其他版本照常可装。
5. tarball 链接把仓库与摘要编码进路径；服务端每次交付都重新取当前文件并哈希校验，
   因此「源站换包」后旧链接在摘要不符时被明确拒绝（409），绝不把新包当作旧包交付。

### 内置演示夹具（`scripts/gen-fixtures.mjs` 生成，真实 ustar+gzip 包）

| 包 | 位置 | 用途 |
| --- | --- | --- |
| `alpha-core@1.2.0` / `alpha-fat@1.2.0` | repo-a | 常规安装；alpha-fat 131 KiB 兼作繁忙压测 |
| `beta-pkg@2.3.1` / `lib-vector@0.9.0` | repo-b | 证明一个地址覆盖两库 |
| `common-utils@1.0.0` | **两库各一份字节完全相同的 tgz**（同 SHA-256 `16c36997…`） | 同名同版同摘要 → 合并为一条 |
| `conflict-pkg@1.0.0` | 两库同名同版、**内容不同**（a=`ed66face…`，b=`526b20b0…`） | 同版摘要冲突 → 下架 + 索引列冲突 |
| `conflict-pkg@2.0.0` | repo-a | 冲突包的其他版本，照常可装 |
| `rotate-pkg@1.0.0` | repo-a（D1 标记 `ROTATE-PKG-V1-ORIGINAL-MARKER-D1`） | 换包演示：`scripts/replace-package.mjs` 生成 D2 新包并改 manifest |
| `oversize-pkg@1.0.0` | repo-a，tgz ≈ 8.06 MiB | 超过 8 MiB 上限 → 固定链接返回 413 |

### 一键试出三个关键流程（含 API 请求与真实 npm 安装）

```bash
# 有 Docker：
docker compose up -d --build
./scripts/registry-demo.sh                 # 自动探测 https://127.0.0.1:18080/registry
# 或在 Compose 网络内运行同一演示（含容器内 npm 与数据卷换包）：
docker compose run --rm registry-demo
docker compose run --rm registry-tester  # 67 项断言（含真实 npm install 与 413/409/503）

# 无 Docker（本仓库沙箱实测路径，Node >= 20）：
npm run registry:local                    # = scripts/run-registry-local.sh
```

`scripts/registry-demo.sh` 每个阶段都有内置 PASS/FAIL 核对并以退出码反映结果，
产物（索引 JSON、409 响应体、各 npm 项目与日志）保存在 `test-output/registry-demo/`。
它会依次演示：

1. **正常安装**：一个 `.npmrc` 指向 `/registry/`，`npm install` 5 个跨两库/合并/
   其他版本的包，逐个核对解包内容标记与 `package-lock.json` 中的 `/registry/tarball/`
   链接；
2. **同版冲突**：索引显示 `conflict-pkg@1.0.0` 两个库的不同摘要且该版本不在可装列表；
   `GET /registry/conflict-pkg/1.0.0` → 404 带冲突明细；`npm install conflict-pkg@1.0.0`
   以 `ETARGET / No matching version` 失败；`conflict-pkg@2.0.0` 安装成功；
3. **换包后访问旧链接**：先下载 D1 固定链接验证 200 且标记为 V1 →
   `node scripts/replace-package.mjs --json` 把 repo-a 的同名包换成 D2 并更新
   manifest → reindex 后新索引给出 D2 链接 → **再请求旧 D1 链接得到 409
   `PINNED_DIGEST_MISMATCH`**（响应同时给出 `pinnedSha256` 与 `actualSha256`）→
   新 D2 链接 200、哈希一致、`npm install rotate-pkg@1.0.0` 装到的是 V2 内容 →
   重新生成夹具恢复 D1，旧链接再次 200 且字节一致；
4. **清单不可用**：把 `data/repo-b/manifest.json` 写成坏 JSON → 索引 503
   `manifest_parse_failed`；把清单改名移走 → 503 `manifest_read_failed`（源站 404）；
   恢复后索引 200（脚本带备份与 EXIT 恢复，默认执行；`SKIP_MANIFEST_FAULT=1` 可跳过）。

手工 API 示例：

```bash
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/registry/index | jq '.counts, .conflicts'
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/registry/conflict-pkg | jq '.versions, .["x-conflicts"]'
# 旧链接（把 <SHA> 换成索引里 rotate-pkg 的 D1 摘要）：
curl --cacert certs/ca.pem -s -i \
  https://127.0.0.1:18080/registry/tarball/a/<D1-SHA256>/rotate-pkg-1.0.0.tgz
```

## 无 Docker 时的本地自测（本仓库已实测）

沙箱/本机没有 Docker 时，用同一套源码直接跑（脚本会生成证书与夹具，并用
`PROXY_HOST_MAP` 把两个域名映射到 `127.0.0.1` 作为 DNS 测试缝；Compose 路径
则走 Docker 内嵌 DNS 的真实别名解析）：

```bash
npm run local           # 基线 HTTP/2 栈：scripts/run-local-selftest.sh（68 断言 + 15 核对）
npm run registry:local  # 新增 npm registry：scripts/run-registry-local.sh（67 断言 + 41 演示核对）
```

`npm run local` 依次启动 `src/origin.js`（:8443）与 `src/proxy.js`（:8080），等待健康后
运行 `scripts/selftest.mjs`（68 项断言）和 `scripts/demo.sh`（15 项核对），
日志与输出保存在 `test-output/`，结束自动清理进程。

`npm run registry:local` 用同一套源码与 host-map 缝启动栈（origin 延迟设 0 以加速），
运行 `scripts/registry-selftest.mjs`（67 项：纯函数聚合/冲突/固定链接/8 MiB/503 故障 +
真实 `npm install`）与 `scripts/registry-demo.sh`（41 项内置核对，覆盖三大关键流程），
日志在 `test-output/registry-local/`。两套 harness 占用相同端口，需串行运行（各自结束会清理进程）。

手动分步：

```bash
npm run certs          # openssl 生成 certs/ca.pem, certs/server.crt, certs/server.key
npm run fixtures       # 生成 data/repo-{a,b} 下的 readme/manifest/真实 tar.gz 包
# 终端 1：
CERT_DIR=$PWD/certs ORIGIN_HOST=127.0.0.1 ORIGIN_DELAY_MS=250 \
  node src/origin.js
# 终端 2：
CERT_DIR=$PWD/certs PROXY_HOST=127.0.0.1 \
  REPO_A_DOMAIN=repo-a.internal REPO_B_DOMAIN=repo-b.internal \
  PROXY_HOST_MAP='repo-a.internal=127.0.0.1,repo-b.internal=127.0.0.1' \
  POOL_MAX_CONNECTIONS=2 POOL_MAX_STREAMS_PER_CONN=1 ORIGIN_DELAY_MS 不用于 proxy \
  node src/proxy.js
# 终端 3：
BASE_URL=https://127.0.0.1:8080 CA_FILE=$PWD/certs/ca.pem node scripts/selftest.mjs
BASE_URL=https://127.0.0.1:8080 CA_FILE=$PWD/certs/ca.pem ./scripts/demo.sh
```

## API 一览

所有接口均为只读回源或池管理/观测；代理对源站只发 `GET`/`HEAD`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/healthz` | 健康检查 + 池快照 |
| GET | `/api/v1` | 接口索引 |
| GET | `/api/v1/pool` | 连接池状态：每条连接的编号、SNI、远端地址、证书 SAN、容量/活跃流、避让域；附两个域名的实时 DNS 解析对照 |
| POST | `/api/v1/admin/pool/reset` | 关闭并清空连接池、重置编号与统计（演示/测试用） |
| GET | `/api/v1/pull/<repo>/<file>` | 回源取件，流式返回文件字节，并带元数据响应头 |
| GET | `/api/v1/pull/<repo>/<file>?format=json` | JSON 信封：元数据 + `sha256` + `contentBase64` |
| GET | `/api/v1/pull/<repo>/<file>?fault=421` | 让源站对**首次跨域尝试**注入 421，演示重试分支 |

`<repo>` 为 `a`（`repo-a.internal` → `data/repo-a`）或 `b`（`repo-b.internal`
→ `data/repo-b`）。文件名仅允许 `[A-Za-z0-9._-]` 且为单层，拒绝路径穿越。

### 回包中的三项必备信息

原始流式响应通过响应头给出（HTTP/2 头名小写）：

```
x-proxy-conn-id: C1            # 最终服务本次取件的连接编号
x-proxy-conn-ids: C1,C2        # 本次实际用过的全部连接（含 421 首试）
x-proxy-handshakes: 1          # 本次取件触发的 TLS 握手次数
x-proxy-fetch-ms: 265          # 取件用时（ms，从请求开始到源站响应头）
x-proxy-attempts: 2            # 源站尝试次数
x-proxy-retried: 1
x-proxy-trace: [{"attempt":1,"connId":"C1","status":421,...}]
```

`?format=json` 响应体对应字段：`connId` / `connIds` / `handshakes` / `fetchMs`
/ `attempts` / `retried` / `originStatuses` / `trace`。

### 手工试跑示例

```bash
# 场景 1：跨域名复用（先 A 后 B，第二次 connId 相同、handshakes=0）
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/api/v1/pull/a/readme.txt?format=json
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/api/v1/pull/b/readme.txt?format=json

# 场景 2：连接繁忙（4 个并发；每连接 1 流名额、上限 2 连接）
for i in 1 2 3 4; do
  curl --cacert certs/ca.pem -D - -o /tmp/p$i.bin \
    https://127.0.0.1:18080/api/v1/pull/a/alpha-fat-1.2.0.tgz &
done; wait

# 场景 3：421 → C2(SNI=repo-b) 专用重试；随后 B 走 C2、A 仍走 C1
curl --cacert certs/ca.pem -s 'https://127.0.0.1:18080/api/v1/pull/b/readme.txt?format=json&fault=421'
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/api/v1/pull/b/readme.txt?format=json
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/api/v1/pull/a/readme.txt?format=json

# 观测池与 DNS/证书闸门数据
curl --cacert certs/ca.pem -s https://127.0.0.1:18080/api/v1/pool | jq .
```

## 策略与需求对照

1. **优先复用有空闲流名额的合格连接**：`ConnectionPool._select()` 只选
   `state=ready`、`capacity-active>0`、未被该域避让的连接；同 SNI 连接优先，
   跨域候选次之（`src/pool.js`）。容量取源站 `SETTINGS_MAX_CONCURRENT_STREAMS`
   与 `POOL_MAX_STREAMS_PER_CONN` 的较小值；槽位在租约授予时即预留，流关闭时释放。
2. **跨域名双闸门**：`acquire()` 先 `resolveAddresses(target)`，复用时
   `_evaluate()` 要求 `normalizeIp(session.socket.remoteAddress)` 命中解析地址，
   且 `extractCertNames(getPeerCertificate())`（SAN/CN）经 `certCoversHost()`
   覆盖目标域；连接还必须 `socket.authorized !== false`（以私有 CA 严格校验）。
   `/api/v1/pool` 的 `resolution` 段把 DNS 结果与每条连接的 `remoteAddress`
   并排暴露，便于核对。
3. **421 一次性专用重试**：首次跨域请求收到 421 后，`pool.markAvoid(C1, domain)`
   把该域加入 C1 的 `avoid` 集合；随后 `acquire({dedicated:true})` 新开一条
   `servername=目标域名` 的连接（严格证书校验）重试一次。重试不再携带故障注入
   头，正常返回文件。
4. **原连接按域避让**：`avoid` 是「连接 × 域名」集合；C1 对 `repo-b` 不再候选，
   但 `repo-a`（同 SNI）照常复用；新 B 连接成为 B 的专用连接。
5. **繁忙等待/另开 + 总量上限 2**：新连接在发起时即计入 `liveCount()`
   （connecting 与 ready 都算）；`liveCount < maxConnections` 才另开，否则请求
   进入 `_waitTick` 等待流释放/连接关闭的广播并重试选择；超时由
   `POOL_REQUEST_TIMEOUT_MS` 控制。
6. **回包可观测**：连接编号、握手次数（按本次 pull 累计）、取件用时、尝试次数、
   轨迹同时出现在响应头与 JSON 体；代理/源站各有一行结构化 JSON 日志。

## 421 是怎么模拟的

真实的 421（RFC 7540 §9.1.2 Misdirected Request）通常由源站按「连接的 SNI/
vhost 绑定」策略返回。本演示源站在正常模式下把两个同 IP、同证书 SAN 的域名
视为可合并（因此跨域复用成功，可演示场景 1）；为确定性地演练 421 分支，源站
支持两种触发方式：

- 请求带 `?fault=421` 或头 `x-test-misdirect: 1`（仅作用于代理的首次尝试，
  见 `src/proxy.js` 中 `fault && attempt === 1`），源站返回 421 JSON；
- 或设置 `ORIGIN_STRICT_SNI=1`，源站对 `:authority` 主机与 TLS SNI 不一致的
  请求自然返回 421（此时跨域复用首试必然 421，同样走重试与避让）。

## 配置项（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `CERT_DIR` | `./certs` | 含 `ca.pem` / `server.crt` / `server.key` |
| `PROXY_HOST` / `PROXY_PORT` | `0.0.0.0` / `8080` | 代理前端 HTTPS/HTTP2 监听 |
| `ORIGIN_HOST` / `ORIGIN_PORT` | `0.0.0.0` / `8443` | 源站监听 |
| `REPO_A_DOMAIN` / `REPO_B_DOMAIN` | `repo-a.internal` / `repo-b.internal` | 两个包库域名 |
| `POOL_MAX_CONNECTIONS` | `2` | 全局连接上限（握手中+已建） |
| `POOL_MAX_STREAMS_PER_CONN` | `4` | 每连接流名额上限（再与源站 SETTINGS 取小；Compose 设为 1 以便演示繁忙） |
| `POOL_REQUEST_TIMEOUT_MS` | `15000` | 等待槽位/握手超时 |
| `ORIGIN_MAX_CONCURRENT_STREAMS` | `4` | 源站 HTTP/2 SETTINGS |
| `ORIGIN_DELAY_MS` | `0` | 源站响应前延迟（Compose/本地自测设 250ms） |
| `ORIGIN_STRICT_SNI` | 未设 | `1` 时按 SNI 严格绑定 authority，自然产生 421 |
| `PROXY_HOST_MAP` | 空 | 测试缝：`domain=ip,domain=ip` 同时驱动 DNS 判定与建连 lookup |
| `REGISTRY_MAX_PACKAGE_BYTES` | `8388608`（8 MiB） | npm registry 单个 tarball 交付上限，超出返回 413 |

前端 TLS 服务器固定 `allowHTTP1: true`，因此同一端口同时服务 HTTP/2（原有
curl/selftest/回源客户端）与 HTTP/1.1（真实 npm）。registry 索引不做跨请求缓存：
每次元数据请求都重读两份 manifest，保证清单故障/换包立即反映（`POST /registry/admin/reindex`
仅用于显式触发一次重建并回传统计）。

## 目录结构

```
src/config.js          配置、DNS/IP/证书 SAN 纯函数、文件名校验、host-map 解析缝
src/pool.js            ConnectionPool：资格判定、槽位、上限、等待队列、421 避让/专用重试
src/registry.js        共享 npm registry：manifest 解析/聚合、合并-冲突规则、packument、
                       repo+sha256 固定链接解析与交付校验、/registry 路由
src/proxy.js           前端 TLS（h2+HTTP/1.1）API、路由、两次尝试编排、元数据回包、
                       registry 路由挂载与 fetchOriginBuffer（复用回源池）
src/origin.js          本地 HTTPS/HTTP2 包库源站（双域路由、421 注入、延迟/流设置）
scripts/gen-certs.sh   生成演示 CA 与双域 SAN 服务器证书（Docker 构建时也执行）
scripts/fixture-util.mjs  确定性 ustar+gzip tar 写入器/哈希/随机 blob（夹具与换包共用）
scripts/gen-fixtures.mjs  生成全部确定性夹具（基线 4 包 + 合并/冲突/换包/超限场景）
scripts/replace-package.mjs  模拟源站换包：重建 rotate-pkg 新摘要并更新 manifest（--json）
scripts/healthcheck.mjs Compose/本地健康检查
scripts/selftest.mjs   基线 68 项端到端断言（含纯函数单测）
scripts/demo.sh        基线三场景 curl 演示 + 15 项内置核对
scripts/run-local-selftest.sh  无 Docker 时一键起基线栈+自测+演示
scripts/registry-selftest.mjs  registry 67 项断言（纯逻辑+HTTP+真实 npm+清单故障）
scripts/registry-demo.sh      registry 场景演示 + 41 项内置核对（安装/冲突/旧链接/503）
scripts/run-registry-local.sh 无 Docker 时一键起 registry 栈+registry-selftest+registry-demo
Dockerfile             单一镜像（origin/proxy/tester/registry-tester/registry-demo 共用）
docker-compose.yml     origin(双别名+data 卷)+proxy+tester+registry-tester+registry-demo
data/repo-a|b/         两个包库的 manifest 与夹具 tgz（含冲突/合并/换包/超限样本）
```

## 测试

- `node scripts/selftest.mjs`：对运行中的栈断言三大 HTTP/2 场景与不变量（连接编号、
  握手计数、上限采样、`[421,200]` 轨迹、避让状态、校验和、响应头、错误处理、
  纯函数闸门）。Compose 中用 `docker compose run --rm tester`。
- `./scripts/demo.sh`：面向人的基线请求演示，末尾用 node 对关键不变量做 PASS/FAIL
  核对并以退出码反映结果。
- `node scripts/registry-selftest.mjs` / `docker compose run --rm registry-tester`：
  registry 的 67 项断言——聚合纯逻辑（合并/冲突/过滤/URL 固定）、线上索引与
  packument、固定链接 200/409/400/404/413、原 pull API 共存、**真实 `npm install`**
  五个跨库包与冲突版本失败、（`REGISTRY_FAULT_FS=1` 主机模式）清单损坏/缺失 → 503。
- `./scripts/registry-demo.sh` / `docker compose run --rm registry-demo`：
  面向人的 registry 全流程演示，41 项内置核对，退出码反映结果。
- 最近一次在本仓库沙箱（Node v22.23.4、npm 10.9.9、无 Docker）的实测结果见
  [`REPORT.md`](./REPORT.md)：registry harness 67/67 + demo 41/41，基线回归 68/68 + 15/15。
