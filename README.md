# 聚水潭抖音上架工具

本仓库是 0.3.13 源码。使用方法见 [使用说明](使用说明.md)，远程任务接口见 [接口说明](remote-control/接口说明.md)。

- `src`、`ui`：桌面程序与界面。
- `src/listing-selection.js`、`src/listing-inspector.js`、`src/publisher.js`：分别负责选品、检查和执行；`src/check-cache.js` 管理可跨设备复用的检查记录。
- `engine`：上架资料转换。`runtime` 保留该版本已编译的转换和验证组件。
- `experiments/rpa_aliyun_slider`：聚水潭验证适配。`vendor/rpa` 是使用到的原 RPA 代码和 489 条轨迹库。
- `tests`：自动化测试。
- `remote-control`：独立的任务管理网页与 AI 接口服务，部署前需配置 HTTPS 代理与权限。

源码未包含聚水潭登录信息、商品库 Token、飞书机器人地址或本机任务数据。运行配置保存在各自电脑的用户数据目录中。

## 构建环境

当前 `scripts/build.cjs` 和 `scripts/build-slider.py` 沿用原开发机的 `D:/店群自动化软件` 依赖与 Python 环境路径，换电脑重新构建时需先配置对应依赖并调整路径；仓库不是完整的 Electron 安装包。现成 Windows 版本另行打包。
