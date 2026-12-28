# 动照互转 LiveBridge

iPhone 实况照片 ⇄ 安卓动态照片（Motion Photo）⇄ 微信可看视频，浏览器本地互转，文件不上传。

在线地址：https://live-photo.330103.xyz

## 功能矩阵

输入（自动识别）：

| 输入 | 说明 |
|---|---|
| 安卓动态照片 JPG | Google Pixel Motion Photo（Container 目录 / 旧 MicroVideo 两种偏移都解析）、三星（MP4 追加 + SEF 尾，box 链定界去尾）、小米/OPPO/vivo（Google XMP 结构）、华为/荣耀（JPEG+MP4+尾标，扫描提取） |
| iPhone 实况照片 | JPG/HEIC 静图 + MOV 配对（可多选两个文件，或 .pvt / .pvt.zip / .zip 包） |
| 普通视频 | MP4 / MOV / WebM，截取片段 + 选封面帧 |

输出：

| 输出 | 说明 |
|---|---|
| 安卓动态照片 `.MP.jpg` | Google Motion Photo 1.0（XMP Container 目录），同时双写旧 MicroVideo 字段兼容老读取方 |
| iPhone 实况 `.pvt.zip` | JPG（Apple MakerNote tag 0x0011）+ MOV（`moov/meta` content.identifier 同 UUID + mebx still-image-time 轨道，封面时刻由 elst 表达）+ metadata.plist |
| 微信可看视频 MP4 | H.264/AAC、yuv420p、≤1280 宽、≤30fps、faststart，聊天/朋友圈直发；源视频已满足兼容条件（H.264、≤1280 宽、已知 ≤30fps、未裁剪）时免转码直出原视频，不加载 ffmpeg.wasm |
| GIF | ≤480 宽、12fps、调色板优化，微信聊天可自动播放 |
| 静图 JPG / 视频 MP4 | 单独提取封面帧 / 内嵌视频 |

微信发实况的正确路径：转换结果先存系统相册并确认能动 → 微信从相册选图 → 大图预览手动打开实况开关（默认关）。版本与机型要求、证据等级见 [docs/research.md](docs/research.md)。

## 架构

纯前端静态站，无服务端：

- 格式封装/解析为自研字节级 JS（`public/lib/format.js`、`mov.js`、`zip.js`，无第三方依赖，浏览器与 Node 共用，测试直接 import）。
- 转码/抽帧/GIF 用 ffmpeg.wasm（`@ffmpeg/ffmpeg` 0.12.15 + `@ffmpeg/core` 0.12.6 单线程，MIT/LGPL，CDN 懒加载；npmmirror → jsDelivr → unpkg 多源回退，单源 45 秒超时自动切换）。选单线程避免 SharedArrayBuffer 的 COOP/COEP 要求。
- 为什么不上服务端：调研结论见 docs/research.md「架构结论」。HEIC 解码是前端短板（Safari 可原生解码，Chrome 不行），服务端 ffmpeg 解 HEIC 同样不可靠，不值得引入上传与隐私成本。

## 本地运行与测试

```bash
cd public && python3 -m http.server 8000   # 打开 http://localhost:8000
node tests/test.mjs                        # 需 ffmpeg/ffprobe 在 PATH
```

测试用合成样本（testsrc 视频 + 封面帧）跑通：视频→Motion Photo→提取（内嵌 MP4 字节级一致）、旧 MicroVideo 解析、三星式追加 MP4+尾巴裁剪、视频→Live Photo 配对（UUID 一致、moov/meta 位置、ftyp qt 品牌、ffprobe 可解码）、.pvt.zip 往返、Motion→Live→Motion 往返、moov 在尾的 MP4 转 Live。

未验证（无法在此环境验证）：真机 iPhone 相册/微信实况识别、各安卓品牌相册识别、HEIC 真机样本。页面文案已如实标注。

## 部署

Cloudflare Pages 静态站，`public/` 为输出目录（见 `wrangler.toml`），自定义域名 `live-photo.330103.xyz`。

```bash
npx wrangler pages deploy public --project-name live-photo-converter
```

## 调研资料

[docs/research.md](docs/research.md)：Apple Live Photo、Google Motion Photo 规范、三星/小米/OPPO/vivo/华为/荣耀封装差异、微信 iOS/Android 实况支持现状、ffmpeg.wasm 能力边界、开源库许可证。每条结论附参考 URL、抓取日期与证据等级。

## 许可证

MIT。ffmpeg.wasm 组件为其各自许可证（MIT/LGPL），经 CDN 加载，未打包进仓库。
