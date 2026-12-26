# 思余上架 · Apple Silicon 预检版

这是独立的 Electron 客户端。app id 为 `cn.siyu.listing.mac`，版本与 Windows 分开，见本目录 package.json。适配 arm64。首版验证对象为聚水潭分销货源和目标抖店。检查只涵盖可从当前账号查证的货源、图片、运费模板及类目规则。不会向商品库发写请求，不能发起正式上架，也不能用检查结果证明平台已接受商品。

## 入口与数据

- 窗口由 main.mjs 创建。index.html、renderer.mjs、app.css 是本地界面。沙箱 preload 暴露六个固定动作，页面没有网络权限。
- workspace.mjs 调用本机比特 SDK。连接方式为本机 54345 端口。先打开独立 Mac 比特环境并按平台要求登录，再选店。Mac 与 Windows 切勿使用同一云同步比特环境。应用无法限制比特自身的跨机同步。
- reader.mjs 复用 Windows 端的登录识别和同源请求函数，限定只读路径和请求方法。每次查店及读货都验证当前账号，换窗口需重连。未获得授权或需验证时停止，原有页面保留。
- inspect.mjs 按来源编码、启用规格、供货价、库存、主图和详情图、SKU 图、运费模板、类目和必填属性逐项检查。仅在内存中对超过 5,000,000 字节的图片生成小于 4,800,000 字节的副本。未核实的图片会保留提示。不检查商品库零售价，不转存或修改原图。
- 没有新增后端、数据库表或后台守护。Mac 没有连接上架中转或 Windows 的 worker。登录由比特环境管理，App 只存账号指纹和观察时间。文件存放在 `~/Library/Application Support/cn.siyu.listing.mac/mac-v1/`，按用途分 logins、bindings、tasks、receipts。回执按绑定和店铺独立保存，缺失时不会引发上架。切换时不读 APPDATA、Windows 安装目录或原有任务。记录都有版本，无法识别时保留原件。
- ledger.mjs 对预检使用独立请求标识。离线模拟按账号、店铺、商品落唯一任务，写入后再执行。结果不明或回执丢失只查原尝试，身份和尝试号一致才能确认。程序内没有真实提交实现，模拟结论不能推断平台真实写入的幂等性。

## 构建与验收

1. 从仓库根目录复用锁文件对应的构建依赖。使用 Node 24，先按全局规则将本次运行的临时目录和缓存指向任务专属 D 盘目录。设置 LISTING_MAC_OUT 为该任务的 out/app 绝对路径。
2. `node --test mac/tests/*.test.mjs` 运行测试。随后运行 `node mac/build.mjs --qa`。它只输出 Mac 独立包、许可证和包外测试入口，不调用 Windows 构建。
3. 经 Tailscale 在 M4 的 `~/DevTest/Listing-tool/<任务号>` 下创建隔离 tmp、cache、out、input、evidence，设置 LISTING_MAC_ROOT、TMPDIR、CLANG_MODULE_CACHE_PATH。input 包含 app、dependencies.txt、package.py、icon.swift、guide.txt 和可选 qa。将原版 Electron arm64 zip 放到 cache，核对 package.json 内固定版本及 SHA-256。用 macOS 的 swift、iconutil、ditto、codesign、hdiutil 构建，命令为 `python3 -B input/package.py <新输出子目录>`。
4. 将打包命令输出的 JSON 存入 evidence/<构建标识>.json，在隔离构建目录以 `python3 -B <源码>/mac/qa/smoke.py <构建标识>` 运行验收。它挂载 DMG，在隔离目录复制和核验完整安装树，运行两次 `思余上架.app/Contents/MacOS/SiyuListingMac --mac-self-test`，随后恢复隔离安装目录。自检只读比特窗口清单并正常退出。测试前把 TMPDIR 指向本次隔离目录。测试程序使用独立数据目录，不能证明实际店铺登录。
5. 在同版本的原始 Electron 下启动 input/qa 进行模拟。默认不访问比特或平台。仅在有指定窗口且该机授权时，设置 LISTING_MAC_QA 为 read、LISTING_MAC_BIT 为窗口序号、LISTING_MAC_SHOP 为店名，验收当前店铺分销列表的第一件。未指定店名时取第一家已授权店铺。登录必须由独立比特环境提供。验收入口不随安装包分发。
6. 当前签名为本机 ad hoc，未做 Developer ID 分发签名或 Apple 公证。首次安装的回退方式是退出并移走应用，保留本机用户目录和比特环境。正式发布和覆盖安装另走全局 release gate。没有自动更新、旧版本接管和 Windows 看门狗配置变动。
