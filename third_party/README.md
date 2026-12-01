# 构建来源与版权声明

本地开发制品附有 WebSpeak 原始 AGPL-3.0-only 文本、依赖声明及可下载的重建材料。包内 sources/ 中的档案为只读源码快照，见 SHA256SUMS。WebSpeak 与本地适配的对应源码另随 source.tar.gz 提供。

| 随运行时提供的代码 | 已核实来源 |
|---|---|
| Vue、runtime-dom、runtime-core、reactivity、shared | Vue 3.5.34，vuejs/core 对应提交 57545e958ae28ed17aa9e0ed321abcd8dc99f752，MIT，附逐包 LICENSE 与 vue-core.tar.gz。 |
| RNNoise 节点与加载器 | @sapphi-red/web-noise-suppressor 0.4.0，提交 1e1e86caca7cb5583aef926ed4b6db3f616b870e。MIT，nodes.tar.gz 含源码、上游补丁与 pnpm 锁。 |
| WASM 的 JS 封装与构建配方 | @shiguredo/rnnoise-wasm 2022.2.0，提交 9a9a1f60b16277734c7e0092c56d67ea60c65b66，Apache-2.0。wasm.tar.gz 的 build-rnnoise.sh 固定 RNNoise 和 Emscripten 3.1.0。 |
| RNNoise C 代码和嵌入系数 | shiguredo/rnnoise 2022.1.0，提交 0aee43d89c685ccadeca5409cb7adc93462f4bc8。附该树的 COPYING、AUTHORS、完整源文件（含源文件内版权声明、rnn_data.c）。 |
| SIMD 能力判断 | wasm-feature-detect 1.8.0，Apache-2.0，附精确源码提交 8bfe6691b0749b53d605f3220f15e68751c4b5b6、npm 发布包及其 LICENSE。 |

WebSpeak web 锁文件校验降噪 npm 包完整性。两份实际 WASM 与 @shiguredo/rnnoise-wasm@2022.2.0 npm 包对应文件逐字节 SHA-256 一致，普通版为 8b60a2ab88fdae2d1a9f940249d0eb072f28ba8e796f7304347b4e07839c8853，SIMD 为 378fd17c294db15ee4e818ba5ef072242a21c8ad7445b483f7f46d7dc4f2c253。此核对没有执行 Emscripten 从 C 源重编。实际随制品分发的依赖和 notices 仍应以最终制品复核。
