# 上架工具模块边界

本文记录当前实现的职责和维护约束。它不是平台接口规范，也不保证商品能够通过平台审核。

## 目录与调用方向

桌面端只维护一份页面。两种应用从同一份 HTML 加载店铺表格、标签页、筛选、登录设置和结果抽屉。构建时按主进程能力装配动作，界面不能授予自己上架权限。

| 需要修改 | 入口 | 负责什么 |
| --- | --- | --- |
| 名称、布局、图标与样式 | `ui/index.html`、`brand.svg`、`theme.css`、`theme-tokens.cjs` | 两端共用。图标源文件随页面打包，Mac 的 ICNS 也从同一矢量文件生成 |
| 通用组件 | `ui/components.js`、`ui/result-drawer.js` | 前者渲染标签、行和进度，后者按店展示明细。界面通过明确的主进程接口取得数据 |
| 窗口状态与联动 | `ui/app.js` | 当前窗口、登录设置、店铺集合、筛选和异步响应的归属。切换窗口后旧响应不能更新新店铺 |
| 运行模式 | `ui/publishing.js`、`ui/preflight.js` | Windows 装配运费、批量设置和上架控制。Mac 装配读货、翻页、预检和本地记录。两端只打包各自的动作脚本 |
| 本机后端与权限 | Windows `src/main.js` 和 `src/preload.cjs`，Mac `src/mac/` | Electron 主进程持有平台接口，预加载脚本只暴露指定操作。Mac 还核对调用页面和主框架，未加载远程工作进程、平台写入和开机恢复 |
| 业务编排 | Windows `src/workspace.js`，只读预检 `src/preview/workspace.mjs` | 按窗口、账号和店铺归属分发操作。预检把请求与进度保存在该店的当前页，货源对象可以跨店共享 |
| 平台读取 | `src/vendor-read.js`、`src/vendor-queries.js`、`src/shops.js` | 共用登录识别、同源查询、字段、店铺授权、运费、类目。写接口仍留在 Windows 的 `vendor-api.js` 和提交流程里 |
| 商品规则 | `src/preflight.js`、`product-images.js`、`category-attributes.js`、`platform-rules.js`、`listing-image-encode.js` | 统一检查商品、规格、图片和类目。预检的来源数据由 `src/preview/inspect.mjs` 适配，处理后不上传 |
| 存储 | Windows `src/state.js`、`account-journal.js`、`listing-receipts.js`，Mac `src/preview/ledger.mjs` | 各自使用本机用户目录。Mac 的登录指纹、绑定、任务、回执分目录保存，无共享数据库、同步写入或 Windows 状态迁移 |
| 服务端 | `remote-control/` | 独立 Python 中转和 SQLite 任务库。受控派单、结果与经营上报仅接原有通道。Mac 预检不连接中转 |
| 构建 | `scripts/build-ui.cjs`、`scripts/build.cjs`、`scripts/mac/` | 共享 UI 生成资源。Windows 附带原有引擎，Mac 只装配 arm64 Electron、只读入口和资源 |
| 验收 | `tests/architecture-boundaries.test.js`、`tests/listing-ui.test.js`、`tests/mac/` | 检查真实依赖图、原界面交互、跨店隔离、丢回执、断网重启、实物包与回退。模拟用例不进入用户应用 |

### 两条执行路径

- Windows 沿用下文的任务流。程序文件名、工作区标识、原数据根目录和看门狗路径维持兼容。对外显示名称独立于安装标识。
- Mac 选择本机比特窗口 → 读当前登录及授权店铺 → 按店读取分销商品 → 校验货源、运费、图片和类目 → 写本店预检回执。预检有关联的请求标识，查询不到终态时不会转成平台成功或调用提交。
- 登录、授权、库存、图片等跨进程结果必须保留账号、窗口和店铺归属。共享代码只定义请求或解释结果。浏览器控制、网络、磁盘写入各归所属进程和适配器。

详见 [Mac 预检与回退](mac-preview.md)。

## Windows 数据流

桌面界面或远程任务提出请求 → 工作区核对当前窗口和店铺 → 选择商品 → 检查商品 → 工作进程准备并提交 → 确认结果 → 商品库反馈和远程任务结果。

AI 任务服务只负责接收、分配任务并保存结果。聚水潭会话、商品库凭据及具体上架执行留在各自的上架电脑。

## Windows 任务模块

| 层次 | 模块 | 职责与边界 |
| --- | --- | --- |
| 界面及入口 | `ui/`、`src/preload.cjs`、`src/main.js`、`src/workspace-tabs.js` | 一个桌面窗口内按比特配置展示标签；每个标签仍绑定独立工作区。界面组件和主题配置集中维护，只通过明确的工作区接口调用业务。 |
| 工作区 | `src/workspace.js` | 绑定比特窗口，协调连接、检查和任务生命周期；不自行实现 SKU 转换或提交数据校验。 |
| 单店任务 | `src/local-store-tasks.js`、`src/remote-task-view.js` | 桌面批量启动按店创建独立任务和记录；远程任务状态映射到相应店铺。单店停止不停止其他任务；已发送但未确认的结果只核对、不重发。 |
| 选品 | `src/listing-selection.js`、`src/sampling.js`、`src/pending.js` | 验证店铺及分组，排除已成功和待确认商品，按店铺抽样。 |
| 检查 | `src/listing-inspector.js`、`src/listing-checks.js`、`src/preflight.js`、`src/check-cache.js`、`src/shared-product-checks.js` | 商品资料版本不变时跨店及跨电脑复用已通过的记录；复用时仍以目标店铺和类目重新核对平台规则及属性，短时缓存规则数据。类目属性缺项不能作为永久不变的商品缺项缓存。 |
| 类目和规格规则 | `src/spec-rule.js`、`src/category-attributes.js`、`src/platform-rules.js` | 根据当前类目规则转换明确的规格名称、标准值与度量单位；仅在可保留全部 SKU 且平台支持备注时迁移固定描述。属性及特殊履约要求各自检查；不确定的信息反馈缺项，不改商品库资料。 |
| 商品库批量预读 | `src/selection-cache.js`、`src/product-batch-cache.js`、`src/product-snapshot.js` | 同账号短时复用分组列表；选品完成后只读取本次选中的商品，同账号的店铺共享商品快照。使用前复核商品版本，变更则重新读取；每店结束或停止后释放其引用。 |
| 平台与商品库 | `src/vendor-api.js`、`src/vendor-transport.js`、`src/vendor.js`、`src/cloud.js`、`src/shops.js` | 封装服务请求、会话和响应；聚水潭限速、验证通过已有传输层处理。 |
| 资料准备 | `src/carrier-catalog.js`、`src/carrier-preparation.js`、`src/carrier-selection.js` | 分账号后台收集、缓存和抽取资料标识；写入前重新确认资料和店铺。缓存不包含 Cookie、Token、商品图片或完整商品包。 |
| 原货源资料 | `src/source-data.js`、`src/listing-source.js` | 按资料编码查找原货源，原货源接口及详情提供可核实的属性；已复用的上架承载资料只用作提交结构，不能视作原商品属性。旧版检查结果仍可在商品版本不变时复用，旧来源属性会重新读取。 |
| 任务执行 | `src/publisher-process.js`、`src/publisher-child.js`、`src/account-supervisor.js`、`src/parallel-store-runner.js`、`src/publisher.js` | 每个比特窗口一个账号 Worker，支持中途增加独立任务，最多 50 家店同时处理；各任务有独立状态、日志和停止控制，共享该账号的平台传输与限速。 |
| 单商品处理 | `src/product-snapshot.js`、`src/listing-source.js`、`src/listing-preparation.js`、`src/listing-submission.js`、`src/listing-outcome.js` | 分别负责商品版本复核、来源识别、资料准备、一次提交和只读结果确认；结果不明确时不重复提交。资料准备可能调用平台图片接口，但不提交商品或修改商品库。 |
| 资源协调 | `src/coordinator.js`、`src/remote-carrier-lock.js`、`src/conversion-queue.js`、`remote-control/carrier_registry.py` | 同一程序内及已配对服务的跨电脑资料占用；用 `p-queue` 限制转换组件进程数量，不限制店铺任务并发数量。已启动的转换要真正结束后才归还名额。 |
| 记录与恢复 | `src/journal-store.js`、`src/account-journal.js`、`src/recovery.js` | 各店及账号的任务记录使用统一的原子文件写入；待确认资料使用随文件版本失效的内存索引，恢复时按账号、店铺和任务核对，未知结果保留待确认。 |
| 自动继续 | `src/job-stop-reason.js`、`src/resume-plan.js`、`src/resume-windows.js` | 分别记录停止原因、保存原任务路由并筛选排队商品、重启后恢复原比特窗口；限频和网络中断退避重试，单店明确发品额度用完时只等待该店。 |
| 数据转换与校验 | `engine/`、`src/product-media.js`、`src/product-images.js`、`src/listing-payload.js` | 在内存或独立转换进程中准备资料，提交前核对店铺、运费、SKU、图片和上架方式；不回写商品包。 |
| SKU 商家编码 | `src/sku-codes.js` | 保留原有编码；空编码根据商品 ID 和规格 ID 生成稳定值，避免不同商品重复使用序号式临时编码。 |
| 反馈 | `src/listing-feedback.js`、`src/feedback-delivery.js`、`src/platform-history.js` | 生成、持久化和发送商品库反馈；网络失败时只重发反馈，不重复上架。 |
| 远程任务 | `remote-control/relay_contract.py`、`remote-control/relay_store.py`、`remote-control/relay_http.py`、`src/remote-agent.js`、`src/store-remote-agent.js`、`src/workspace-remote.js`、`src/workspace-remote-jobs.js` | 服务端分别负责请求校验、任务存储及 HTTP 路由；批量入口以事务创建每店独立任务，客户端复用桌面端检查和提交逻辑。旧接口的多店单任务仍按整批停止处理。 |

## 维护约束

- 窗口、账号、店铺和货源锁不可跨任务误用。已提交但结果不明确时先查询结果，不能直接重复提交；服务端已进入写入的资料占用不会因客户端离线自动过期。
- 同一任务服务内，不同窗口的 AI 任务对同一店铺排队，并将成功、待确认商品结果记录到共享服务；后续选品以店铺和商品为键排除。未配对、旧版或不走 AI 服务的其他电脑仍无法获得此项跨电脑去重保障。
- 原始商品资料、SKU 图片、库存和类目不能在转换中凭空补造；品牌的“无品牌”仅按现有上架规则处理。
- 承载资料可能被其他商品改写，不应把它的类目或属性当作原货源。缺少可信原货源数据时报告缺项，不能以承载资料补充。
- 预检只记录检查结论，不等于聚水潭或抖店已接受上架。白底图不得从主图或旧模板补充。
- 平台接口访问、重试及验证应复用现有客户端和控制组件；不要在界面或转换代码里重新实现。
- 商品库反馈和本地任务日志各自负责自己的状态。反馈失败不能伪造成功，也不能因为重发反馈重复上架。
- 新功能优先调用现有模块及项目采用的 Electron、Node、`ws`、比特浏览器 SDK、Python 和 RPA 封装；引入新依赖须有明确用途和锁定版本。
- 自动恢复只使用新任务中保存的原账号、窗口、店铺、分组、运费模板和商品 ID；手动停止和缺少原路由的旧任务不自动恢复。写入请求一旦可能发出就必须保留待确认，不依赖重发判断结果。
- 程序重启时，已启用且配对信息完整的远程窗口会在后台恢复接收；未启用或账号不匹配时不会代替用户切换登录。比特窗口未打开时任务继续等待。
- 修复应同时覆盖正常结果、失败与中断恢复，并使用模拟服务测试；真实平台验证须确认目标店铺、方式和去重状态。

## 已知待整理

Python 转换器目前通过 `engine/legacy_adapter.py` 调用共用转换规则，店铺、库存和商品输入以参数传递，在内存里组装数据包；正式转换不再改写旧脚本全局变量、命令行参数，也不写临时数据包。旧脚本的命令行入口仍保留原有全局设置，尚未整体重写；桌面程序仍按商品启动独立转换进程。继续整理时必须保持旧版数据包对照和多场景测试。

`workspace.js` 和 `publisher.js` 仍有任务生命周期和资料占用的协调代码需要继续收敛。远程服务以后发布时必须将 `server.py`、`relay_contract.py`、`relay_store.py`、`relay_http.py` 和 `carrier_registry.py` 一起部署，不能只替换入口文件。任何拆分都应以职责和行为测试为依据，而不是单纯增加文件数量。现有多店压力测试使用模拟平台，不能替代真实 20—50 店平台验收。

每个比特窗口启动一个独立账号 Worker；同一 Worker 最多同时运行 50 个店铺任务，超过的排队。每店有独立运行对象、进度和日志，同账号共用平台请求队列。用户可在对应上架窗口设置请求并发，默认 4，范围 1～20；保存后新请求按新上限执行，已发送的请求不会被中断。启动间隔仍为 250 毫秒，这些是程序设置，并非平台公布的限制。该队列的网络超时从实际发送后开始，避免大量请求排队时被错误判为超时；平台限频仍可能降低整体速度。转换组件每个账号最多同时运行 4 个，以免 50 店同时启动大量转换进程。

资料池默认缓存最多 5000 条候选标识，实际数量取决于账号里可读取的分销资料。后台分页读取并抽样预热；缓存最多保留 24 小时，完整扫描 30 分钟内不重复，旧容量的缓存会重新扫描。首次没有缓存时，只等第一页候选资料即可开始，不必等完整扫描；任务开始前停止后台扫描，让上架使用平台请求队列。候选标识不代表平台永久可用，每次写入前仍读取并确认目标店铺、资料和商品版本。非聚水潭或原货源无法匹配的商品从候选池选取；没有候选时暂缓，不悄悄退回旧固定资料。提交会更新所选聚水潭资料，商品库的商品内容不被改写。资料复核目前确认资料 ID、货源 ID 和类目，并不逐项核对平台最终保存的标题、图片及 SKU。

同一程序实例内按资料标识排他。不同电脑只有配对到同一新版远程服务的窗口才能共享资料占用，未配对窗口仍只有单机保护；旧版本也不受新版协调约束。已配对但服务失联时不静默退回单机占用。2026-11-26 对一次跨店真实复用进行了事后核对，旧草稿的标题、规格及抽查图片未见被后一个商品覆盖；同店复用、其他资料及实际货源关系仍未验证，不能把这次观察扩大为全面保证。

人工和 AI 启动的任务共享店铺进度上报：`src/store-progress-reporting.js` 在原账号目录保存每店任务快照，约 12 秒续报，终态立即排队；断线重发使用冻结的序号与内容。窗口凭据只向上架中转提交，`remote-control/progress_reporting.py` 验证窗口及店铺范围后投递给经营汇总。中转以认证窗口、比特配置、原任务和店铺生成稳定批次标识，较旧序号不应覆盖较新状态。逐商品结果仍由原回执负责，进度快照不计入上架结果，也不会重新提交商品。经营汇总专用凭据只留在服务端。

### 执行日志

沿用 listing-receipts 的原任务编号、父任务执行编号、窗口、店铺与商品标识。图片准备、平台受理、逐品结果和中转回执分别记录，技术日志不作为提交或释放资料的证据。运行时需支持 node:sqlite。新版看门狗认证心跳获授权后才写独立的有限队列，仅守护负责传送；旧守护无路由时自动停用。网络、目录或队列故障不修改商品任务，不影响待核查状态。回退先停用汇总执行日志开关并确认路由停用。
