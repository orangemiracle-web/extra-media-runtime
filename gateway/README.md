# 节点交付使用的 Gateway

本仓库为节点提供两个独立构建输入。在已固定的源码提交上先执行 npm run bootstrap，再分别执行 npm run build:runtime 和 npm run build:gateway。浏览器目录 dist/ 包含文件清单与对应源码；Gateway 输出在 .build/gateway/dist/，搭配上游同一提交的 package.json、锁文件及为目标平台编译的 Opus 依赖运行。

节点集成在调用 createVoiceGatewayServer 时显式设置 autoReconnect 为 false，签票和 WSS 升级使用同一实例。Gateway 补丁保留会话关闭时取消迟到拨号的行为。可用 npm run test:gateway 在已准备原生依赖的构建目录运行假 TS 回归。WebRTC 的地址与 UDP 范围是集成配置输入，R1 验收使用 WSS。

站点配置、账号数据、TLS 和节点镜像编排由集成项目保管。构建及来源见[仓库说明](../README.md)。
