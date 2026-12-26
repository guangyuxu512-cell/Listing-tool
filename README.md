# 思余上架

Windows 版本读取 [package.json](package.json)，Apple 芯片 Mac 的预检版读取 [独立版本配置](scripts/mac/package.json)。两端使用同一套界面，分别保存本机状态。见 [目录与模块边界](docs/architecture.md) 和 [Mac 构建、预检与回退](docs/mac-preview.md)。

使用方法见 [使用说明](使用说明.md)，远程任务接口见 [接口说明](remote-control/接口说明.md)，回执、经营汇总和溯源接口见 [上架回执与溯源](remote-control/上架回执与溯源.md)，AI 换图和分批派单见 [上架资料包](remote-control/上架资料包.md)。

运行 `npm test` 时会先安装远程接口测试所需的 Python 依赖。

- `src`、`ui`：桌面程序与界面。
- `src/listing-selection.js`、`src/listing-inspector.js`、`src/publisher.js`：分别负责选品、检查和执行；`src/check-cache.js` 管理可跨店铺、跨设备复用的检查记录。完整边界和待整理部分见 [模块边界](docs/architecture.md)。
- `engine`：上架资料转换。`runtime` 保留该版本已编译的转换和验证组件。
- `experiments/rpa_aliyun_slider`：聚水潭验证适配。`vendor/rpa` 是使用到的原 RPA 代码和 489 条轨迹库。
- `tests`：自动化测试。
- `remote-control`：独立的任务管理网页与 AI 接口服务，部署前需配置 HTTPS 代理与权限。

上架检查从聚水潭读取目标店铺和类目的 SKU 规格规则，分别检查商品已选规格与是否允许自定义；仅在规则和完整选项明确时判定不符合。规则未返回或选项不完整时标记未核实。检查结果通过商品库既有的上架反馈接口按商品版本和店铺记录，历史结果需重新检查才能取得 SKU 明细；这不改变商品库自己的自动预检、商品资料或 AI 分组。

源码未包含聚水潭登录信息、商品库 Token、飞书机器人地址或本机任务数据。运行配置保存在各自电脑的用户数据目录中。

## Windows 构建环境

在项目目录运行 `npm ci`、`npm test` 和 `npm run build`。构建桌面资源需要仓库中的 `runtime/publisher-engine.exe` 和 `runtime/jst-slider.exe`。`JST_DEPS_ROOT` 可选，用于明确指定另一套已安装的 Node 依赖；默认使用项目自己的依赖。

重建转换组件需使用 Windows Python 环境安装 `requirements-engine.txt`，再运行 `python scripts/build-engine.py`；`JST_ENGINE_DIST` 可指定输出目录。重建滑块组件需安装 `requirements-slider.txt`，再运行 `python scripts/build-slider.py`。滑块默认使用仓库 `vendor/rpa` 内的 RPA 代码和原轨迹库；`JST_RPA_ROOT` 可明确指定替代的 RPA 根目录，`JST_SLIDER_DIST` 可指定输出目录。

Windows 便携包通过 `scripts/package-portable.py` 在已验签的基线运行时上组装。构建、正式签发和设备验收分别执行。
