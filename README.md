# Walk Into Memory · 走进回忆

> 把一张照片变成可以「走进去」的混合现实记忆 —— 面向 **PICO 4 Ultra** 的 WebXR 高斯泼溅（Gaussian Splatting）体验。纯网页应用，无需安装 APK，用 PICO 自带浏览器打开即可进入 MR。

实机录屏（PICO 4 Ultra · MR 透视 · Red Car 50 万高斯高清）：

https://github.com/user-attachments/assets/61a5d30f-a22d-494b-9fd0-22318f590481

> 这是 720p / 30 fps 的轻量版演示（约 8.7 MB），方便在 README 里直接播放；仓库里也带了同一份文件：[`docs/media/walk_to_memory_demo.mp4`](docs/media/walk_to_memory_demo.mp4)。

---

## 这是什么

一张普通的 2D 照片（`pictures/Red_car.jpg`）经过 Apple ML Sharp 变成 3D 高斯场景，再被清理 / 调平 / 精简到 **50 万个高斯点**，压成 SPZ 放进网页。
戴上 PICO 4 Ultra 进入 MR 后：

- 初始只有 **纯 MR 透视**，没有任何 UI、按钮或照片 —— 就像什么都没发生；
- **右手拇指 + 食指连续捏合两下**，照片才在**你当前看向的方向**「刷」地浮现（粒子从近到远铺开）；
- 第一次右手双捏同时触发背景音乐 *TimeMachine* 循环播放；退出 MR / 切走页面音乐即停；
- 走进照片里，**伸手拂过**会让附近的高斯像尘埃一样飘散，收手聚回；**握拳**会起风；**左手双捏**可以在 MR 透视和全沉浸（黑球）之间切换。

桌面浏览器直接打开也能预览（OrbitControls 鼠标转圈看），只是没有手势。

## 手势与交互

| 手势 | 效果 | 说明 |
| --- | --- | --- |
| 进入 MR 后（默认） | 纯透视，无照片无 UI | 场景先隐藏，等第一次右手双捏才出现 |
| 右手连续捏合两下 | **在当前视角刷新照片** | 重新摆到正前方并重播粒子浮现（约 2.8 s）；首次触发循环播放 `TimeMachine.mp3` |
| 左手连续捏合两下 | 切换 **MR 透视 ⇄ 全沉浸** | 全沉浸 = 周围渐黑（黑球），再次双捏回到透视 |
| 握拳约 0.3 秒（任一手） | **起风**（阵风） | 微风常驻，握拳在微风上叠加一阵强风，约 1–2 s 衰减回去 |
| 张开手掌伸进画面附近 | **伸手拂尘 · 粒子消散** | 手附近的高斯变透明、缩小并飘散，手移开/收手后聚回 |

判定细节（`web/src/xrInput.ts`）：

- 一次「捏合」= 拇指尖与食指尖距离 `< 4 cm` 并保持 ≥ 30 ms（松开阈值 6 cm，回滞防抖）；
- 双捏 = 两次独立捏合起点间隔在 **0.65 s** 内；同一物理捏合若同时被关节距离和 PICO 的 `selectstart` 报到，0.15 s 内合并；
- 左右手通过 `XRSession.inputSources` 的 `handedness` 判定，缺失/重复时用几何位置（相机右方向投影）兜底；
- 也兼容手柄：扣扳机两下 = 刷新照片，握把两下 = 切换沉浸。

## 技术架构

```
pictures/Red_car.jpg
   │  Apple ML Sharp（单图 → 3D 高斯，约 118 万个，真实尺度）
   ▼
build/sharp_ply/Red_car.ply
   │  scripts/convert_photos.py
   │    · 画框外裁掉   · 前景人物保护 + 人物背后补背板   · 抗沿视线拉丝
   │    · RANSAC 找地面调平，估计相机高度   · 64×64 网格分层抽样
   │    · 局部密度尺度补偿 + 边缘 alpha 羽化（不留黑边）
   ▼
web/public/scenes/{high,light}/Red_car.spz + .json
   │  Vite 6 + three.js 0.180 + @sparkjsdev/spark (WebXR)
   ▼
PICO 4 Ultra 浏览器 →「进入 PICO 4 Ultra MR 空间」
   · WebXR passthrough（MR 透视）+ 手部追踪（XRHand 关节）
   · 顶点着色器逐高斯做：浮现 reveal / 风 wind / 拂尘消散 touch dissolve / 沉浸边缘
```

运行时要点：

- **渲染**：`SparkRenderer` 直接渲染 `.spz`，`blurAmount 0.35`、`maxStdDev √8`、`minSortIntervalMs 22`，`frameBufferScaleFactor 0.85`；
- **摆位**：场景原点对齐用户当前视线正前方，人站在场景内 `WALK_IN_DEPTH = 4.28 m` 处（保持原始拍摄视角的构图），整体缩放 `SCENE_SCALE = 1.15`，最近的高斯点离眼睛约 **1.5 m**；
- **离线**：`web/public/sw.js`（Service Worker）在首次在线加载时预缓存整套 12 个文件（HTML / JS bundle / 50 万场景 / sidecar / 图片 / 音乐 / 图标），保存为 Web 应用后**断网、不连电脑也能打开**；
- **兼容处理**：强制 three.js 走 `XRWebGLLayer`（绕开 Chromium 125 上 `createProjectionLayer` 尺寸不完整的问题）。

## 仓库结构

```
MR_walk_to_memory/
├─ web/                          # PICO 4 Ultra WebXR 应用（Vite + TypeScript）
│  ├─ index.html                 # 进入 MR 的入口页（桌面预览 + 进入按钮）
│  ├─ src/
│  │  ├─ main.ts                 # 场景加载、摆位、照片刷新、音乐、沉浸、渲染循环
│  │  ├─ xrInput.ts              # 手势识别：双捏 / 握拳 / 伸手拂尘 / 左右手判定
│  │  ├─ splatEffects.ts         # 高斯着色器效果：reveal / wind / touch dissolve / immersion
│  │  ├─ manifest.ts / types.ts  # 场景清单与类型
│  └─ public/
│     ├─ scenes/high/Red_car.spz # 50 万高斯高清场景（6.3 MB）+ sidecar .json
│     ├─ scenes/light/Red_car.spz# 25 万高斯轻量场景（3.1 MB）
│     ├─ pictures/Red_car.jpg    # 原始照片
│     ├─ audio/TimeMachine.mp3   # 循环背景音乐
│     ├─ sw.js                   # Service Worker 离线缓存
│     ├─ manifest.webmanifest    # PWA 清单（保存为 Web 应用）
│     └─ icons/
├─ scripts/
│  ├─ convert_photos.py          # 照片 → ML Sharp → 清理/调平/精简 → SPZ + manifest
│  └─ launch_pico.ps1            # 一键：adb reverse + 起本地服务 + PICO 浏览器打开
├─ tools/walk-into-memory/       # 内嵌上游 xibihe/walk-into-memory 的 pipeline/wim（MIT）
├─ pictures/Red_car.jpg          # 源照片
├─ docs/media/                   # 演示视频（720p30 轻量版）
├─ THIRD_PARTY_NOTICES.md
└─ LICENSE (MIT)
```

## 快速开始（在自己的 PICO 4 Ultra 上跑）

环境：Node.js 20+、PICO 4 Ultra（开启开发者模式 / USB 调试）、Windows PowerShell（`launch_pico.ps1` 用）。

```powershell
cd web
npm install
npm run build          # tsc --noEmit && vite build

# 方式 A：一键脚本（需 adb 在 PATH 或 ANDROID_HOME）
powershell -ExecutionPolicy Bypass -File ..\scripts\launch_pico.ps1

# 方式 B：手动
npm run preview -- --host 0.0.0.0 --port 5173
adb reverse tcp:5173 tcp:5173
# 然后在 PICO 浏览器打开 http://localhost:5173
```

在 PICO 里点 **「进入 PICO 4 Ultra MR 空间」**，允许手部追踪后：

1. 起初是纯 MR 透视（没有照片，没有 UI）；
2. 右手拇指+食指捏两下 → 照片在当前视角浮现；
3. 左手捏两下切全沉浸 / 回透视；握拳起风；伸手进画面拂散粒子。

> 手机/电脑浏览器直接开 `http://localhost:5173` 是桌面预览模式（无 WebXR 时按钮禁用，鼠标拖动预览）。

### 断开电脑离线使用（PWA）

第一次在 PICO 浏览器里联网打开后，Service Worker 会把整个应用（含 50 万场景与音乐）缓存下来。
用 PICO 浏览器菜单把页面 **添加到桌面 / 保存为 Web 应用**，之后即便拔掉数据线、关闭电脑、断开网络，从桌面图标启动也能直接进 MR。
（改动了前端资源后记得把 `web/public/sw.js` 的 `CACHE_NAME` 递增，避免命中旧缓存。）

## 重新生成高斯场景（可选）

想换自己的照片时：

1. 安装 [Apple ML Sharp](https://github.com/apple/ml-sharp)（`pip install` 该仓库；模型权重 `sharp_2572gikvuh.pt` 首次运行自动下载，也可用 `TORCH_HOME` 指定已有缓存）。**注意其权重仅限非商业研究用途**。
2. 安装处理管线依赖：`pip install -r tools/walk-into-memory/pipeline/requirements.txt`（numpy / scipy / plyfile / opencv / torch，另需 `torchvision` 做人物检测）。
3. 把照片放进 `pictures/`，运行：

```bash
python scripts/convert_photos.py Red_car     # 也可以不带参数处理 pictures/ 下全部照片
# 产出 web/public/scenes/{light,high}/<name>.spz + .json，并重建 web/public/scenes/manifest.json
```

4. 网页目前锁定单张照片：把 `web/src/main.ts` 顶部的 `SCENE_ID` 改成新的照片名即可。

`scripts/convert_photos.py` 在 `pipeline/wim` 基础上做了针对 MR 透视的定制：前景人物保护（Mask R-CNN）、人物后补背板防视差漏光、抗拉丝、64×64 网格分层抽样、局部密度尺度补偿、仅 alpha 的边缘羽化等。输出两档：`light` 25 万 / `high` 50 万高斯。

## 常用可调参数

`web/src/main.ts` 顶部：

| 常量 | 默认值 | 含义 |
| --- | --- | --- |
| `SCENE_ID` | `"Red_car"` | 展示哪张照片（对应 `scenes/manifest.json` 的 `id`） |
| `QUALITY` | `"high"` | `high` = 50 万高斯，`light` = 25 万 |
| `WALK_IN_DEPTH` | `4.28` | 眼睛走进场景的深度（米，原场景尺度），决定构图与视角 |
| `SCENE_SCALE` | `1.15` | 整个立体场景的缩放（等比放大视觉尺寸） |
| `REFRESH_DISTANCE` | `-WALK_IN_DEPTH * SCENE_SCALE` | 场景原点相对眼睛的位置（负 = 站在场景里），当前最近高斯 ≈ 1.5 m |
| `MUSIC_URL` | `"/audio/TimeMachine.mp3"` | 第一次右手双捏后循环播放的音乐 |

`web/src/xrInput.ts` 顶部：`PINCH_START_DIST 0.04`、`PINCH_END_DIST 0.06`、`PINCH_HOLD_SEC 0.03`、`DOUBLE_PINCH_WINDOW_SEC 0.65`、`FIST_TIP_DIST 0.078`、`FIST_HOLD_SEC 0.28` 等手势阈值。

## 已知限制

- 目前只支持单张照片（`Red_car`），页面没有切换 UI —— 这是有意为之的极简 MR 体验；
- 手部追踪精度受 PICO 环境光与遮挡影响，捏合太轻/太快可能识别不到（所以改成了「连续两下」）；
- 50 万场景 SPZ 约 6.3 MB，首次加载需几秒（之后走 Service Worker 缓存）；
- ML Sharp 权重仅限非商业研究用途；`TimeMachine.mp3` 仅作演示，版权归原作者。

## 致谢

- [xibihe/walk-into-memory](https://github.com/xibihe/walk-into-memory) —— 项目概念与高斯处理管线（MIT，`tools/walk-into-memory/` 内嵌其 `pipeline/wim`）
- [apple/ml-sharp](https://github.com/apple/ml-sharp) —— 单图 3D 高斯
- [@sparkjsdev/spark](https://github.com/sparkjsdev/spark) · [three.js](https://github.com/mrdoob/three.js) —— WebXR 高斯渲染

许可见 [LICENSE](LICENSE)，第三方组件见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。