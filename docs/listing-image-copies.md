# 0.3.54 上架图片

采集插件传 HTTPS 原链接。运营中心由 OPERATIONS_CAPTURE_PROCESSING_ENABLED 控制新回执的图片预处理。切换为 0 前，先验收中转和客户端，确认原图队列没有处理中、待处理或待补的失败项。继续挂载原存储并提供历史 URL。无商品库改写。

客户端匿名读取公开 HTTPS 的前 32 字节并核对文件总长度。无法取得长度时按流计数。上限为 5,000,000 字节，等于上限沿用原流程。超限才在独立的本机 Chromium 渲染环境编码，保留长宽比和透明通道。压缩副本小于 4,800,000 字节。输入超过 32 MiB、解码超过 4000 万像素、超限动图或无法保留必要尺寸时返回单品错误。转存与样式处理完再检查实际图片，必要时仅对结果补压一次并转存复核。任何失败均发生在商品写入和提交之前。遇到临时网络错误沿用逐商品重试。

中转使用现有窗口 worker 鉴权。POST /listing-api/v1/worker/image-copies 接收 image/jpeg 或 image/png 二进制，X-Profile-Id、X-Library-Base、X-Shop-Id 必须与当前窗口、目录和活跃回执范围一致。返回 url、size、sha256。GET /listing-api/v1/image-copies/{name} 供聚水潭临时转存。副本按窗口、库、店和内容去重，放在数据库同级的 .image-copies 独立目录。最后一次上传 24 小时后不可读，每小时回收过期副本。AI 首图和商品库原件均不在这里。无数据库迁移。旧程序可以继续用新版中转，回滚顺序为先恢复运营中心原开关、再切换客户端和中转，保留原绑定和日志。

验收用 node --test tests/listing-image-limit.test.js tests/production-worker-50.test.js 和 python -m unittest discover -s remote-control -p test_image_copies.py。JST_ELECTRON_HOME 指向已核验运行时后执行 node --test tests/electron-image-copy.test.js。全部使用合成资料。