# 上架工具模块边界

本文记录当前实现的职责和维护约束。它不是平台接口规范，也不保证商品能够通过平台审核。

## 数据流

桌面界面或远程任务提出请求 → 工作区核对当前窗口和店铺 → 选择商品 → 检查商品 → 工作进程准备并提交 → 确认结果 → 商品库反馈和远程任务结果。

AI 任务服务只负责接收、分配任务并保存结果。聚水潭会话、商品库凭据及具体上架执行留在各自的上架电脑。

## 职责

| 层次 | 模块 | 职责与边界 |
| --- | --- | --- |
| 界面及入口 | `ui/`、`src/preload.cjs`、`src/main.js` | 展示配置、选择和进度；只通过明确的工作区接口调用业务。 |
| 工作区 | `src/workspace.js` | 绑定比特窗口，协调连接、检查和任务生命周期；不自行实现 SKU 转换或提交数据校验。 |
| 选品 | `src/listing-selection.js`、`src/sampling.js`、`src/pending.js` | 验证店铺及分组，排除已成功和待确认商品，按店铺抽样。 |
| 检查 | `src/listing-inspector.js`、`src/listing-checks.js`、`src/preflight.js`、`src/check-cache.js`、`src/shared-product-checks.js` | 商品资料版本不变时跨店及跨电脑复用已通过的记录；旧通过记录可结合商品库快照重建，单个账号 Worker 中同商品并发检查只执行一次。店铺提交和尺码模板仍分别绑定各自店铺。 |
| 商品库批量预读 | `src/product-batch-cache.js`、`src/product-snapshot.js` | 选品完成后后台读取本次选中的商品；同一账号的店铺共享商品快照，读取并发受控。使用前复核商品版本，变更则重新读取；每店结束或停止后释放其引用。 |
| 平台与商品库 | `src/vendor-api.js`、`src/vendor-transport.js`、`src/vendor.js`、`src/cloud.js`、`src/shops.js` | 封装服务请求、会话和响应；聚水潭限速、验证通过已有传输层处理。 |
| 资料准备 | `src/carrier-catalog.js`、`src/carrier-preparation.js`、`src/carrier-selection.js` | 分账号后台收集、缓存和抽取资料标识；写入前重新确认资料和店铺。缓存不包含 Cookie、Token、商品图片或完整商品包。 |
| 任务执行 | `src/publisher-process.js`、`src/publisher-child.js`、`src/account-supervisor.js`、`src/parallel-store-runner.js`、`src/publisher.js` | 每个比特窗口一个账号 Worker，支持中途增加独立任务，最多 50 家店同时处理；各任务有独立状态、日志和停止控制，共享该账号的平台传输与限速。 |
| 单商品处理 | `src/product-snapshot.js`、`src/listing-source.js`、`src/listing-preparation.js`、`src/listing-submission.js`、`src/listing-outcome.js` | 分别负责商品版本复核、来源识别、资料准备、一次提交和只读结果确认；结果不明确时不重复提交。资料准备可能调用平台图片接口，但不提交商品或修改商品库。 |
| 资源协调 | `src/coordinator.js`、`src/remote-carrier-lock.js`、`src/conversion-queue.js`、`remote-control/carrier_registry.py` | 同一程序内及已配对服务的跨电脑资料占用；用 `p-queue` 限制转换组件进程数量，不限制店铺任务并发数量。已启动的转换要真正结束后才归还名额。 |
| 记录与恢复 | `src/journal-store.js`、`src/account-journal.js`、`src/recovery.js` | 各店及账号的任务记录使用统一的原子文件写入；待确认资料使用随文件版本失效的内存索引，恢复时按账号、店铺和任务核对，未知结果保留待确认。 |
| 自动继续 | `src/job-stop-reason.js`、`src/resume-plan.js`、`src/resume-windows.js` | 分别记录停止原因、保存原任务路由并筛选排队商品、重启后恢复原比特窗口；限频和网络中断退避重试，单店明确发品额度用完时只等待该店。 |
| 数据转换与校验 | `engine/`、`src/product-media.js`、`src/product-images.js`、`src/listing-payload.js` | 在内存或独立转换进程中准备资料，提交前核对店铺、运费、SKU、图片和上架方式；不回写商品包。 |
| 反馈 | `src/listing-feedback.js`、`src/feedback-delivery.js`、`src/platform-history.js` | 生成、持久化和发送商品库反馈；网络失败时只重发反馈，不重复上架。 |
| 远程任务 | `remote-control/relay_contract.py`、`remote-control/relay_store.py`、`remote-control/relay_http.py`、`src/remote-agent.js`、`src/store-remote-agent.js`、`src/workspace-remote.js`、`src/workspace-remote-jobs.js` | 服务端分别负责请求校验、任务存储及 HTTP 路由；客户端分别负责领取回传和独立任务的追加恢复，复用桌面端检查和提交逻辑。 |

## 维护约束

- 窗口、账号、店铺和货源锁不可跨任务误用。已提交但结果不明确时先查询结果，不能直接重复提交；服务端已进入写入的资料占用不会因客户端离线自动过期。
- 同一任务服务内，不同窗口的 AI 任务对同一店铺排队，并将成功、待确认商品结果记录到共享服务；后续选品以店铺和商品为键排除。未配对、旧版或不走 AI 服务的其他电脑仍无法获得此项跨电脑去重保障。
- 原始商品资料、SKU 图片、库存和类目不能在转换中凭空补造；品牌的“无品牌”仅按现有上架规则处理。
- 预检只记录检查结论，不等于聚水潭或抖店已接受上架。白底图不得从主图或旧模板补充。
- 平台接口访问、重试及验证应复用现有客户端和控制组件；不要在界面或转换代码里重新实现。
- 商品库反馈和本地任务日志各自负责自己的状态。反馈失败不能伪造成功，也不能因为重发反馈重复上架。
- 新功能优先调用现有模块及项目采用的 Electron、Node、`ws`、比特浏览器 SDK、Python 和 RPA 封装；引入新依赖须有明确用途和锁定版本。
- 自动恢复只使用新任务中保存的原账号、窗口、店铺、分组、运费模板和商品 ID；手动停止和缺少原路由的旧任务不自动恢复。写入请求一旦可能发出就必须保留待确认，不依赖重发判断结果。
- 修复应同时覆盖正常结果、失败与中断恢复，并使用模拟服务测试；真实平台验证须确认目标店铺、方式和去重状态。

## 已知待整理

Python 转换器目前通过 `engine/legacy_adapter.py` 调用共用转换规则，店铺、库存和商品输入以参数传递，在内存里组装数据包；正式转换不再改写旧脚本全局变量、命令行参数，也不写临时数据包。旧脚本的命令行入口仍保留原有全局设置，尚未整体重写；桌面程序仍按商品启动独立转换进程。继续整理时必须保持旧版数据包对照和多场景测试。

`workspace.js` 和 `publisher.js` 仍有任务生命周期和资料占用的协调代码需要继续收敛。远程服务以后发布时必须将 `server.py`、`relay_contract.py`、`relay_store.py`、`relay_http.py` 和 `carrier_registry.py` 一起部署，不能只替换入口文件。任何拆分都应以职责和行为测试为依据，而不是单纯增加文件数量。现有多店压力测试使用模拟平台，不能替代真实 20—50 店平台验收。

每个比特窗口启动一个独立账号 Worker；同一 Worker 最多同时运行 50 个店铺任务，超过的排队。每店有独立运行对象、进度和日志，同账号共用平台请求队列。该队列的网络超时从实际发送后开始，避免大量请求排队时被错误判为超时；平台限频仍可能降低整体速度。转换组件每个账号最多同时运行 4 个，以免 50 店同时启动大量转换进程。

资料池默认缓存最多 5000 条候选标识，实际数量取决于账号里可读取的分销资料。后台分页读取并抽样预热；缓存最多保留 24 小时，完整扫描 30 分钟内不重复，旧容量的缓存会重新扫描。首次没有缓存时，只等第一页候选资料即可开始，不必等完整扫描；任务开始前停止后台扫描，让上架使用平台请求队列。候选标识不代表平台永久可用，每次写入前仍读取并确认目标店铺、资料和商品版本。非聚水潭或原货源无法匹配的商品从候选池选取；没有候选时暂缓，不悄悄退回旧固定资料。提交会更新所选聚水潭资料，商品库的商品内容不被改写。资料复核目前确认资料 ID、货源 ID 和类目，并不逐项核对平台最终保存的标题、图片及 SKU。

同一程序实例内按资料标识排他。不同电脑只有配对到同一新版远程服务的窗口才能共享资料占用，未配对窗口仍只有单机保护；旧版本也不受新版协调约束。已配对但服务失联时不静默退回单机占用。聚水潭承载资料重复使用后是否影响此前抖店草稿及实际货源关系，仍须用真实商品核验；不能把模拟测试或平台提交成功当成这一点已证实。
