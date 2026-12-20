# Third-party notices / 第三方说明

本仓库的原创代码（`web/` 的 WebXR 应用、`scripts/` 的场景转换与启动脚本等）采用 MIT 许可，见 [LICENSE](LICENSE)。
以下组件/资源来自第三方，各自保留其原有许可：

## xibihe/walk-into-memory — MIT, © 2026 xibihe
项目思路与高斯泼溅处理管线来自 [xibihe/walk-into-memory](https://github.com/xibihe/walk-into-memory)。
`tools/walk-into-memory/pipeline/wim/` 与 `pipeline/photo_to_splat.py` 原样取自该仓库（其 `LICENSE` 一并保留在 `tools/walk-into-memory/LICENSE`），
`scripts/convert_photos.py` 在其基础上的二次开发，用于把 ML Sharp 的单图 3DGS 清理、调平、分层精简并导出为本项目 WebXR 需要的 `light/high` 两档 SPZ 场景。

## Apple ML Sharp — 未包含在本仓库
`scripts/convert_photos.py` 调用 Apple 开源的 [apple/ml-sharp](https://github.com/apple/ml-sharp) 完成「单张照片 → 3D 高斯」。
本仓库**不包含** ML Sharp 的代码与模型权重，需自行安装；其模型权重采用 Apple Machine Learning Research Model License，**仅限非商业研究用途**。
用该权重生成的场景（本仓库 `web/public/scenes/` 下的 SPZ 即由该流程生成）也受相同条款约束，商用前请自行确认。

## Spark / three.js / SPZ
- [@sparkjsdev/spark](https://github.com/sparkjsdev/spark) — MIT，WebXR 高斯泼溅渲染器。
- [three.js](https://github.com/mrdoob/three.js) — MIT。
- SPZ 压缩格式 — Niantic Labs，MIT；实现参考 `tools/walk-into-memory/pipeline/wim/spz.py`。

## 音乐
`web/public/audio/TimeMachine.mp3` 仅用于本项目的演示与录屏，版权归原作者所有，请勿商用。