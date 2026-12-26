# 思余上架 · Mac 预检版

适用 Apple 芯片 Mac。本版读取当前比特窗口的分销资料和已授权抖店，仅进行本地检查。没有派单、提交、图片转存、商品库写回或自动上架能力。供货价用于线下核对，无法代替实际零售价或平台审核。

## 如何使用

在本机打开比特，使用与 Windows 分开的窗口。应用通过本机 54345 端口读取窗口列表。点标题栏「连接设置」或标签栏「＋」，选择窗口。已有登录可直接读取。需要登录时点「打开平台登录页」，在该窗口完成平台验证后读取。不得把 Windows 在用的同步比特环境当作独立会话。

在目标店铺一行点「读取」，选分销商品，点「预检」。结果面板显示 SKU、货源、运费、类目、属性和图片情况。图片在内存中处理。超过 5,000,000 字节才会尝试生成小于 4,800,000 字节的副本。检查失败会保留原因。预检通过只代表本次可查证项目通过。

## 代码和数据

共用 [上架项目界面与组件](architecture.md)，桌面端只有一份 `ui/index.html`。预检版使用 `ui/preflight.js`。主进程、权限桥及原生窗口在 `src/mac/`。查询、检查、记录分别由 `src/preview/reader.mjs`、`inspect.mjs`、`ledger.mjs` 负责。比特窗口和店铺的归属由 `workspace.mjs` 核对。

应用标识为 `cn.siyu.listing.mac`。数据保存在 `~/Library/Application Support/cn.siyu.listing.mac/mac-v1/`。每个文件都有格式版本。现有版本兼容读取 v1，不会导入 Windows 数据，不会自动覆盖损坏或更高版本的记录。

| 子目录 | 内容 |
| --- | --- |
| `logins` | 窗口和账号指纹及观察时间。密码与实际登录态留在比特 |
| `bindings` | 各窗口按账号绑定的最近店铺。换账号后旧选择不生效 |
| `tasks` | 原子保存的任务意图与尝试标识。用户主动刷新预检会生成一次新的只读记录 |
| `receipts` | 分账号绑定和店铺的预检回执。查阅记录不触发上架 |

离线防重测试按账号、店铺和商品标识去重，不以重试次数、窗口或换进程创建第二次模拟提交。结果不明只查原尝试。缺证据时保留未知，已确认或明确拒绝才落回执。实际平台写入不在当前版本内。

## 构建与验证

1. 开发机按仓库锁文件使用 Node 24 和现有构建依赖。将本次进程的临时目录和缓存指向专属测试路径，Windows 用 `D:\DevTest\Listing-tool\<任务号>`，设置 `LISTING_MAC_OUT` 为其下 `out\app` 的绝对路径。不要使用生产配置。
2. 运行 `node --test tests/architecture-boundaries.test.js tests/listing-ui.test.js tests/mac/*.test.mjs`，再运行 `node scripts/mac/build.mjs --qa`。构建不改根版本或 Windows 的输出。
3. 在 Apple 芯片 Mac 的 `~/DevTest/Listing-tool/<任务号>` 创建 tmp、cache、out、input、evidence。令 `LISTING_MAC_ROOT` 指向任务目录，`TMPDIR` 指向本次 tmp。将上一步产出的 app、dependencies.txt 和包外 qa 放在 input，同时放入 `scripts/mac/` 下的 package.py、icon.cjs、guide.txt 和 `tests/mac/smoke.py`。将 `scripts/mac/package.json` 中指定的 Electron darwin-arm64 ZIP 放在 cache。压缩包摘要必须吻合。
4. 在任务目录运行 `python3 -B input/package.py <构建标识> >evidence/<构建标识>.json`，用未使用过的字母数字标识。该步骤将 `ui/brand.svg` 转为 ICNS，核对应用架构、版本、临时签名和磁盘映像。签名为本地 ad hoc，未经 Apple 公证。请保持系统安全策略。
5. 运行 `python3 -B input/smoke.py <构建标识>`。这会挂载映像，逐项核对复制，独立数据目录启动两次，读取比特窗口清单并退出，最后还原测试应用目录。不会启动上架或连接中转。
6. 在隔离目录用上述 Electron 的 `Contents/MacOS/Electron input/qa` 运行模拟。默认只使用模拟店铺和本机图片。仅在指定窗口获准后，设置 `LISTING_MAC_QA=read`、`LISTING_MAC_BIT=<窗口号>`。可用 `LISTING_MAC_SHOP` 指定店名，否则取首家可用店铺，读取第一页第一件货源。只读检查登录和商品。平台要求本人验证时原页保留，不执行额外提交。测试入口和演示数据不随应用分发。

## 回退与发布边界

关闭应用。第一次安装撤回时只移走应用，保留以上用户数据与独立比特环境。升级后回退须从已核验的正式渠道取回兼容旧版。状态格式变化要先验证备份可恢复，未兼容时不得直接共用。隔离目录撤回不能当作生产版本降级验证。

仓库的构建命令只产生开发测试包。正式签名、GitHub 精确 CI、发布检查、安装和实店验收需要独立证据。
