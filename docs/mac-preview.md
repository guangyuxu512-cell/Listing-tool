# 思余上架 · Apple 芯片 Mac

0.1.5 使用 Windows 的原桌面程序和商品库选品流程。当前验证到提交前为止。Mac 不启动远程派单、后台上架、图片转存或业务结果回传。单店预检通过不代表平台已接收。

## 如何使用

1. 打开本机比特浏览器。「连接设置」和「＋」可以分别按分组选择窗口。本机接口默认端口为 54345。不要跨设备同时操作同一个同步浏览器环境。
2. 选择已有平台会话的窗口，点「读取登录」。需设置自动登录时，在「连接设置」展开「自动登录」，凭据只在本机输入。填写后点「保存并启用」。仅有已登录的会话，不代表本机已保存自动登录凭据。窗口标签提示「待验证」时，在对应的比特窗口按平台要求完成本人验证。Mac 不代做滑块。确认当前账号匹配、查店成功且页面没有待完成验证后，首次加载中断的店铺、历史任务状态和已选模板会自动补读。
3. 连接商品库。选店铺、商品库分组、运费模板、数量和上架方式。在平台修改运费模板后，点该店模板右侧的刷新按钮，无需重新读取登录。已选模板仍可用时保留原选择，已删除时请重新选择。点「预检」或「预检选中」，到「查看结果」核对 SKU、类目和图片。缺少商品库授权时无法进行对应的商品检查。
4. 图片在本地内存中处理，主图、详情和 SKU 图按 URL 去重。原图超过 5,000,000 字节才处理副本，要求处理结果小于 4,800,000 字节。读取或处理失败会反映在预检结果里。

## 数据与组件

模块入口见 [桌面端结构](architecture.md)。桌面窗口、连接、账号、原商品库和店铺任务共用同一套源文件。Mac 专属的执行适配位于 `src/mac/checks.mjs`。它调用原选品和检查代码，生成本地记录。真实上架、图片写入和远程接单关闭，无法由页面打开。预检会查询商品库及 SKU 规则接口，不能把它当成对平台写入的测试。

应用标识为 `cn.siyu.listing.mac`。新数据根目录为 `~/Library/Application Support/cn.siyu.listing.mac/desktop-v1/`。各平台不共用本地磁盘数据，也不导入 Windows 状态。平台能否同时保持多地会话取决于平台策略。

| 项目 | 保存方式 |
| --- | --- |
| 账号和浏览器绑定 | 各工作区的 `publisher-state.json` 由 StateStore 管理。登录凭据等敏感字段用 Electron safeStorage 加密，自动登录只有在本机保存并启用后才生效 |
| 任务 | 同一店铺队列中明确标为预检。检查开始前先在 `mac-v1/tasks` 记下意图，进程异常中断后不恢复为上架 |
| 回执 | `mac-v1/receipts` 按账号、窗口和店铺分开，验证任务与尝试标识后再读回 |
| 旧测试数据 | 0.1.2 和更早的 `~/Library/Application Support/cn.siyu.listing.mac/mac-v1/` 保留原文件，不能替代新版登录凭据或商品库配置 |

模拟提交按账号、店铺和商品标识去重。结果不明只查原尝试，缺证据保持未知。应用实际运行只生成预检回执，不生成模拟销售结果。

## 构建与验证

1. 开发机按仓库锁文件使用 Node 24 和现有构建依赖。将本次进程的临时目录和缓存指向专属测试路径，Windows 用 `D:\DevTest\Listing-tool\<任务号>`，设置 `LISTING_MAC_OUT` 为其下 `out\app` 的绝对路径。不要使用生产配置。
2. 运行 `node --test tests/architecture-boundaries.test.js tests/listing-ui.test.js tests/mac/*.test.mjs`，再运行 `node scripts/mac/build.mjs --qa`。构建不改根版本或 Windows 的输出。
3. 在 Apple 芯片 Mac 的 `~/DevTest/Listing-tool/<任务号>` 创建 tmp、cache、out、input、evidence。令 `LISTING_MAC_ROOT` 指向任务目录，`TMPDIR` 指向本次 tmp。将上一步产出的 app、dependencies.txt 和包外 qa 放在 input，同时放入 `scripts/mac/` 下的 package.py、icon.cjs、guide.txt 和 `tests/mac/smoke.py`。将 `scripts/mac/package.json` 中指定的 Electron darwin-arm64 ZIP 放在 cache。压缩包摘要必须吻合。
4. 在任务目录运行 `python3 -B input/package.py <构建标识> >evidence/<构建标识>.json`，用未使用过的字母数字标识。该步骤将 `ui/brand.svg` 转为 ICNS，核对应用架构、版本、临时签名和磁盘映像。签名为本地 ad hoc，未经 Apple 公证。请保持系统安全策略。
5. 运行 `python3 -B input/smoke.py <构建标识>`。这会挂载映像，逐项核对复制，独立数据目录启动两次，读取比特窗口清单并退出，最后还原测试应用目录。不会启动上架或连接中转。
6. 在隔离目录运行上述 Electron 的 `Contents/MacOS/Electron input/qa`。默认走模拟店铺。设置 `LISTING_MAC_QA=read` 和 `LISTING_MAC_BIT=<窗口号>` 后只匹配该机旧版已选窗口、登录和店铺，读取授权店铺与这家店的运费模板，无法匹配则停止。该步骤不读取真实商品库商品，不启动浏览器或重复登录。测试入口与演示数据不随应用分发。

## 回退与发布边界

关闭应用。第一次安装撤回时只移走应用，保留以上用户数据与独立比特环境。升级后回退须从已核验的正式渠道取回兼容旧版。状态格式变化要先验证备份可恢复，未兼容时不得直接共用。隔离目录撤回不能当作生产版本降级验证。

仓库的构建命令只产生开发测试包。正式签名、GitHub 精确 CI、发布检查、安装和实店验收需要独立证据。
