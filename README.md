# Extra Media Runtime

> [English README](README_en.md)（英文快照，不随开发进度实时更新，以本中文页为准）

本仓库基于 WebSpeak v0.3.3 构建两个组件：浏览器中的 **Media Runtime** 负责嵌入会话、实时降噪和成员语音混音；服务端的 **语音 Gateway** 负责连接 TeamSpeak。上游版本与提交见 [UPSTREAM](UPSTREAM)。

## 构建制品

| 目标 | 输出目录 | 制品说明 |
| --- | --- | --- |
| 浏览器 Media Runtime | `dist/` | 浏览器静态文件，附版本清单（`release.json`）、校验和（`SHA256SUMS`）、对应源码包（`source.tar.gz`）和许可证 |
| 语音 Gateway | `.build/gateway/dist/` | 服务端 JavaScript，运行时还需安装上游锁定的依赖 |

## 本地构建

在 Linux 上准备 Node.js 24、npm、Git、GNU tar、GNU coreutils、`patch` 和 `curl`。从仓库根目录执行：

```sh
npm run bootstrap      # 获取并校验上游源码，安装锁定的依赖
npm run build:runtime
npm test               # 运行 Runtime 合同测试
npm run build:gateway
```

两个目标可以单独构建。打包浏览器制品时，会从当前 Git 提交生成对应源码包，请先提交对已跟踪文件的修改。嵌入 Runtime 时，在配置中填写宿主页面的精确 HTTPS Origin，见[配置示例](config.example.json)。专用语音中继可设置 `WEBSPEAK_RELAY_AUTO_RECONNECT=false` 关闭自动重拨。

如需验证 Gateway，在同一 Linux 环境中构建网关后执行：

```sh
npm run gateway:native
npm run test:gateway
```

集成测试使用模拟 TeamSpeak 传输。从源码编译 Opus 时需要 Python、Make、C++ 编译器和 Node.js 头文件。

## 协议与许可

[Protocol v3](protocol) 保留 v1、v2 协商支持。WebSpeak 及本仓库的对应源码沿用 [AGPL-3.0-only](LICENSE)，第三方组件的来源和许可证见[第三方声明](third_party/README.md)。
