# 调研汇总：动态照片格式互转与微信兼容

> 调研日期：2026-12-28。参考站 https://videotolive.app/zh/ 仅作功能参考，未复制其代码、文案或素材。
> 每条结论标注证据等级【规范证实 / 社区实测 / 未验证】并附参考 URL 与抓取日期。
> 本文件由两份调研稿合并：第一部分为格式规范与各品牌封装，第二部分为微信支持现状与 ffmpeg 能力边界。

## 架构结论（由调研决定）

- **纯前端本地处理，不上服务端。** 理由：格式互转的核心是字节级封装（JPEG XMP/EXIF MakerNote、MP4/MOV box、ZIP），浏览器 JS 可完成；转码/抽帧/GIF 由 ffmpeg.wasm 单线程版完成（约 3 秒素材可接受）；HEIC 解码是唯一前端短板（ffmpeg.wasm 基于 FFmpeg 5.1.4 无 HEIF 支持、Chrome 无原生解码），但可由 Safari 原生解码或引导用户导出 JPG 兜底，不值得为此引入服务端上传与隐私成本。服务端 ffmpeg 解 HEIC 同样不可靠（需 libheif），更说明服务端收益低。
- 输出策略：安卓 Motion Photo V2（Google 规范 + 双写旧 MicroVideo 字段）、iPhone Live Photo（MakerNote tag 0x0011 + moov/meta content.identifier + mebx still-image-time 轨道 + .pvt 包）、微信 MP4（H.264/AAC 兼容参数，兜底必备）、GIF（聊天备选）。
- 微信路径：生成目标机型格式 → 存系统相册确认能动 → 微信从相册选图并手动打开实况开关。第三方生成文件能否被各机型相册/微信识别【未验证】，须真机矩阵验证后才能宣传，页面文案已如实标注。

---

# 手机动态照片格式规范与互转技术调研

> 抓取 / 核实日期：**2026-12-28**（下文每条参考链接均于该日抓取）。
> 证据分级：**【规范证实】**= 官方规范 / 官方文档明文；**【社区实测】**= 真机样张逆向、开源工具实测或多源一致的社区结论；**【未验证】**= 单一来源、说法冲突或本调研未取得样张复核，落地前必须真机验证。
> 说明：Apple、三星及国内厂商均未公开完整的字节级格式规范，相关细节只能来自真机样张逆向与社区工具；只有 Google/Android Motion Photo 有公开规范。本文只记录格式事实与自研实现要点，不复制任何参考站点的代码、文案或素材。

## 0. 结论先行

1. **两大阵营**【社区实测】：Apple 是「双文件 + 共享 UUID 配对」（JPEG/HEIC + MOV）；Android 主流是「单文件拼接」（JPEG 主图后追加完整 MP4，靠 XMP 或厂商尾标定位视频）。华为纯血鸿蒙、旧款 vivo 是双文件例外。
2. **互转本质是重新封装，不是重编码**【社区实测】：静图字节与视频字节大多可原样保留，只需重写配对元数据（UUID / XMP / 尾标）。只有编码不兼容（HEVC 在部分浏览器/微信端不可播、WebM、旋转标记等）时才需要 ffmpeg 转码。
3. **微信能看的前提是先被系统相册识别为实况资产**【社区实测】：微信朋友圈/聊天发送实况时读的是系统相册的资产类型，文件字节正确但没进相册、或相册不认，微信里就没有实况开关。所以输出必须按目标手机生成对应格式，并引导用户「保存到相册 → 微信选图时打开实况开关」。
4. **通用兜底输出建议**：iPhone 目标 → Apple Live Photo 配对（`.pvt.zip` 内含 JPG+MOV+metadata.plist）；Android 目标 → Google Motion Photo V2 兼容的 `.MP.jpg`（同时写新旧两套 XMP 字段），并按品牌可选叠加 OPPO/vivo/华为荣耀私有标记；无法识别时兜底提供 MP4/GIF。

---

## 1. Apple Live Photo

### 1.1 配对文件结构【社区实测】

- 一张 Live Photo = 静图（`.JPG` 或 `.HEIC`）+ 配对视频（`.MOV`，通常 H.264/HEVC + 可选 AAC，约 3 秒），两者靠**同一个 UUID 字符串**绑定；PhotoKit 中视频是同一资产的 `pairedVideo` 资源。
- 参考：https://findutils.com/blog/how-live-photos-work-heic-mov-and-the-content-identifier-that-pairs-them/ （2026-12-28）
- 参考：https://github.com/LimitPoint/LivePhoto （2026-12-28）

### 1.2 静图侧：MakerNote AssetIdentifier【社区实测；tag 名经 ExifTool 证实】

- JPEG：EXIF APP1 段（`Exif\0\0`）→ IFD0 的 `0x8769`（Exif IFD 指针）→ Exif IFD 中的 `0x927C`（MakerNote）。
- Apple MakerNote 以 `"Apple iOS\0"` 开头，其后是版本/字节序标记，MakerNote IFD 从 MakerNote 起始偏移 14 字节处开始；**IFD 内 value offset 相对 MakerNote 起始（byte 0）计算**，与普通 TIFF 相对 TIFF 头不同，解析/构造时必须特殊处理。
- MakerNote 内 **tag `0x0011`（十进制 17）** 即配对 UUID：ExifTool 命名为 `ContentIdentifier`，Apple Image I/O 的 MakerApple 字典中键为 `17`，部分社区文档称 `AssetIdentifier`，三者是同一字段。类型 ASCII（type=2），count=37（36 字符 UUID + NUL 结尾），形如 `XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX`（大写十六进制带连字符）。
- HEIC：同样的 EXIF（含 MakerNote tag `0x0011`）存放在 HEIF 的 EXIF 元数据 item 中（经 `meta`/`iinf`/`iloc` 定位），配对逻辑相同；但 HEIC 有多个辅助图（深度、增益图、缩略图）时各有 XMP/EXIF item，必须按 `pitm` + `iref/cdsc` 找到主图对应的那一份，改错 item 不生效。
- 参考：https://exiftool.org/TagNames/Apple.html （2026-12-28，tag `0x0011` = ContentIdentifier）
- 参考：https://getlivephoto.com/blog/live-photo-file-format-content-identifier （2026-12-28）
- 参考：https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md （2026-12-28，含 HEIC 多 item 踩坑）

### 1.3 视频侧：content.identifier 元数据【社区实测】

- MOV 的 `moov/meta`（注意：QuickTime 风格的 `meta` 是**普通容器 box，无 version/flags**；与 MP4 中作为 full box 的 `meta` 不同）内含 `hdlr`（handler type `mdta`）、`keys`、`ilst` 三个子 box。
- `keys` 中声明键名 `com.apple.quicktime.content.identifier`（mdta 命名空间），`ilst` 中对应序号的 `data` box（type=1，UTF-8）存放与静图完全相同的 UUID 字符串。
- 真机文件通常还带伴随键 `com.apple.quicktime.live-photo.auto` 与 `com.apple.quicktime.full-frame-rate-playback-intent`；是否必需【未验证】，社区工具为对齐真机而一并写入。
- **大坑**：`ffmpeg -movflags use_metadata_tags` 把元数据写进 `moov/udta/meta`，AVFoundation/iOS 不从那里读配对 ID，ExifTool 却把两处都显示为 `[Keys]`，会出现「工具检查通过、导入失败」。
- 参考：https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md （2026-12-28）
- 参考：https://findutils.com/blog/how-live-photos-work-heic-mov-and-the-content-identifier-that-pairs-them/ （2026-12-28）

### 1.4 视频侧：still-image-time 元数据轨道【社区实测，必需性有争议】

- 真机 MOV 含一条 timed metadata 轨道：`trak` 内 `mdia/minf/stbl/stsd` 的 sample entry 为 `mebx`，其 `keys` 声明 `com.apple.quicktime.still-image-time`（新文件还有 `com.apple.quicktime.live-photo-still-image-transform`）。
- 轨道只有一个 sample，sample 值恒为 `-1`（0xFF 标记），**封面时刻由 sample 在时间线上的位置表达**：`edts/elst` 先放一段 empty edit（media_time=-1）把 sample 延迟到封面时刻，再接 1 tick 的 media edit。例：iPhone 15 Pro / iOS 18.5 样张 timescale=600、empty edit=740 tick → 封面时刻 740/600≈1.2333 s。解析需联读 `mdhd`（timescale）、`stsd`、`stts`、`elst`。
- 轨道通常还有 `tref/cdsc` 引用指向视频轨，声明该元数据描述哪条视频轨。
- **争议**：有社区工具实测称某真机配对 MOV 无此轨道、仅靠 UUID 也能导入，并据此不写；另有大量实现（含参考站）认为 `PHLivePhoto` 创建/相册识别需要此轨道。结论：**生成时应写入**（对齐真机形态），读取时无此轨道则封面时刻按未知处理（见 §7）。
- 参考：https://issues.apache.org/jira/browse/TIKA-4777?page=com.atlassian.jira.plugin.system.issuetabpanels%3Acomment-tabpanel&focusedCommentId=18095262 （2026-12-28，真机样张结构）
- 参考：https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md （2026-12-28，反例）

### 1.5 `.pvt` 包与 `.livp`【社区实测】

- `.pvt` 是 package 文件夹（macOS/iOS 显示为单个条目），内含三件：同名静图、同名 MOV、`metadata.plist`。plist 只声明版本键 `PFVideoComplementMetadataVersionKey = "1"`，配对关系不在 plist 里。
- 网页/邮件传输时把整个 `.pvt` 文件夹打成 ZIP，即 `.pvt.zip`；解压后把文件夹（或同时选中 JPG+MOV）存入 iPhone 照片 App 即可识别。`.livp` 本质也是装着静图+视频（+可选 plist）的 ZIP，是第三方工具生态的包法。
- 文件名相同有助于导入工具配对，但系统配对的决定因素是 UUID 一致；UUID 不一致时同名也只是两个普通文件。
- 参考：https://getlivephoto.com/blog/live-photo-file-format-content-identifier （2026-12-28）
- 参考：https://pypi.org/project/livephoto-toolkit/ （2026-12-28）

### 1.6 相册识别条件（汇总）【社区实测】

1. 静图 MakerNote tag `0x0011` 存在且为合法 UUID 字符串；
2. MOV `moov/meta` 的 `com.apple.quicktime.content.identifier` 与之逐字符相同；
3. MOV 为 QuickTime 容器（`.mov`，`ftyp` 品牌建议 `qt  `），含可播的视频轨（H.264/HEVC）；
4. 建议含 still-image-time 轨道（见 §1.4 争议）；
5. 两文件作为同一资产导入（同选保存 / `.pvt` 包），只存静图则动态丢失。
- 任一条件缺失的典型症状：照片 App 只显示静图、视频变成独立文件、或 `PHLivePhoto` 创建报错（如 PHPhotosErrorDomain 3302 一类）。
- 参考：https://scriptingapp.github.io/guide/Device Capabilities/Live Photo from a video （2026-12-28；URL 含空格，引用时需编码）

---

## 2. Google Motion Photo（Android 官方规范）

唯一有公开规范的一家：Android Developers《Motion Photo format 1.0》。以下除注明外均为【规范证实】。
参考：https://developer.android.com/media/platform/motion-photo-format （2026-12-28）

### 2.1 文件布局

- 单文件：主图（JPEG / HEIC / AVIF，可带 Ultra HDR GainMap）+ 追加的次级视频文件。JPEG 情形下视频紧跟 JPEG EOI（`FF D9`）之后，中间无分隔，视频以 `ftyp` box 开头。
- HEIC/AVIF 情形下视频装在顶层 `mpvd`（Motion Photo Video Data）box 内，`mpvd` 必须是主图所有 box 之后的最后一个顶层 box；其 8 字节 box 头计入 Padding（见 §2.3）。
- 视频容器为 MP4（`video/mp4`）或 MOV（`video/quicktime`），主视频轨编码 AVC/HEVC/AV1，可选 AAC 音轨（44.1/48/96 kHz），可选第二条高分辨率视频轨与 `application/motionphoto-image-meta` 元数据轨（帧评分，非必需）。

### 2.2 文件名【规范证实】

- 写入方应使用匹配正则 `^([^\s\/\\][^\/\\]*MP)\.(JPG|jpg|JPEG|jpeg|HEIC|heic|AVIF|avif)` 的文件名，即主名以 `MP` 结尾，如 `PXL_20261228_120000.MP.jpg` 或 `IMG_0001MP.jpg`。
- 读取方在文件名不符合时**可以**忽略 XMP 与内嵌视频——所以生成时务必用 `.MP.jpg` 命名，重名序号放在 `MP` 之前。

### 2.3 Camera XMP 字段

命名空间 URI `http://ns.google.com/photos/1.0/camera/`，规范默认前缀 `Camera`；**真机文件普遍用前缀 `GCamera`**（前缀只是别名，解析应按 URI 匹配，生成建议用 `GCamera` 以兼容存量读取方）【社区实测】。

| 字段 | 类型 | 含义 |
|---|---|---|
| `GCamera:MotionPhoto` | Integer | `1`=按动态照片处理；`0`/负数/其他值=普通照片。注意编辑器可能残留 `1` 而视频已被剥离，读取方必须再确认视频真的存在 |
| `GCamera:MotionPhotoVersion` | Integer | 格式版本，规范 1.0 定义为 `1`（社区常称此代为 V2 以区别 MicroVideo V1，字段值仍写 `1`） |
| `GCamera:MotionPhotoPresentationTimestampUs` | Long | 封面帧在视频中的呈现时间戳，微秒；`-1`=未指定。缺失时读取方应取视频时长一半附近的帧 |

### 2.4 Container 目录

- 命名空间：`Container` = `http://ns.google.com/photos/1.0/container/`，`Item` = `http://ns.google.com/photos/1.0/container/item/`（真机亦见 `GContainer` 前缀，URI 相同）。
- `Container:Directory` 是有序的 `Container:Item` 结构数组，顺序即文件内物理顺序，各项紧密排列；第一项必须是唯一的 `Primary` 主图。
- 每项属性：`Item:Mime`（必填，如 `image/jpeg`、`image/heic`、`video/mp4`、`video/quicktime`）、`Item:Semantic`（必填，取值 `Primary` / `MotionPhoto` / `GainMap` 等）、`Item:Length`（次级项必填，为该项在文件中的实际字节数；主图项应为 `0`，其长度靠解析主图本身得到）、`Item:Padding`（仅主图项可有，表示主图编码结束到下一项之间的填充字节数；JPEG 可选，HEIC/AVIF 必填且=8，即 `mpvd` 头长）。
- `MotionPhoto` 项必须唯一且**位于文件末尾，其后不得再有任何字节**（规范要求；三星/OPPO/vivo 的厂商尾数据违反此条，见 §3，解析时不能假设视频到 EOF）。
- Ultra HDR 时必须另有 `GainMap` 项，且排在视频项之前。

### 2.5 旧版 MicroVideo 字段【规范证实：已删除；社区实测：存量仍多】

- `GCamera:MicroVideo`（`1`=动态）、`GCamera:MicroVideoVersion`（常见 `1`）、`GCamera:MicroVideoOffset`、`GCamera:MicroVideoPresentationTimestampUs`（微秒，可 `-1`）是 MicroVideo V1 字段；现行规范明确删除并要求读取方忽略，定位视频改用 Container 的 `Item:Length`。
- 但旧 Pixel、小米老机型及大量第三方工具仍只写/只读这套字段。**生成策略：新旧两套同时写**（MotionPhoto + Container + MicroVideo + MicroVideoOffset），兼容面最大；解析策略：两套都读、互相校验。

### 2.6 提取内嵌 MP4 的偏移算法

设文件总长 `fileSize`，主图解析长度 `primaryLen`（JPEG 走 marker 到 EOI 的长度，含 GainMap 时主图项之后还有 GainMap 项）。

1. **Container 法（规范）**：视频起点 = `primaryLen + (Primary.Padding||0) + Σ(视频项之前各次级项的 Item:Length)`；视频长度 = 视频项 `Item:Length`。无 GainMap、无 Padding、无尾数据时退化为 `videoOffset = fileSize - Item:Length`。
2. **MicroVideo 法（旧版）**：`MicroVideoOffset` 是「从文件末尾倒数到视频起点的字节数」，即 `videoOffset = fileSize - MicroVideoOffset`，且通常等于视频长度（无尾数据时）。
3. **校验**：`videoOffset + 4` 处应为 ASCII `ftyp`；再按 ISO-BMFF box 链（size+type）走完顶层 box 得到视频真实结束位置，**不要**用 `rfind(FF D9)` 找 JPEG 结尾（视频数据里会出现伪 `FF D9`），也不要假设视频结束=EOF（厂商尾数据）。
4. **兜底扫描**：XMP 缺失/损坏时，在 JPEG EOI 之后扫描 `ftyp`，候选起点 = `ftyp` 位置 − 4，逐个验证 box 链含 `moov`+`mdat` 且长度合理。
- 参考：https://developer.android.com/media/platform/motion-photo-format （2026-12-28）
- 参考：https://blog.ylin314.cn/ed03bbfe818d/ （2026-12-28，社区解析顺序）
- 参考：https://deepwiki.com/googleinterns/libmphoto/7.1-motion-photo-format （2026-12-28，libmphoto 实现说明）

### 2.7 XMP 存放位置【规范证实 + 社区实测】

- JPEG：APP1 段，段头标识 `http://ns.adobe.com/xap/1.0/\0` 后跟 XMP XML；单个 APP1 段长上限 65533 字节，超限需 Extended XMP（本场景字段少，正常不超）。EXIF APP1 与 XMP APP1 是两个独立段，顺序建议 EXIF 在前、XMP 在后。
- HEIC：XMP 为 HEIF 元数据 item（见 §1.2 的多 item 注意）。

---

## 3. 各厂商实际封装差异

总览【社区实测】：

| 品牌 | 形态 | 动态标记 | 视频定位 | 私有扩展 |
|---|---|---|---|---|
| Google Pixel | 单文件 JPEG(+GainMap)+MP4 | `GCamera:MotionPhoto` | Container `Item:Length`（旧：`MicroVideoOffset`） | 无（规范本家） |
| 三星 Galaxy | 单文件 JPEG+MP4+SEF 尾 | XMP + `MotionPhoto_Data` 标记/SEF | SEF 索引 / Container（Length 含尾） | SEF trailer、HEIC 用 `mpvd`+`sefd` |
| 小米 HyperOS/MIUI | 单文件 JPEG(+GainMap)+MP4 | `GCamera:MotionPhoto` 或旧 `MicroVideo` | `Item:Length` / `MicroVideoOffset` 反推 | 基本无（另有 EXIF `0x8897` 说法，见下） |
| OPPO/一加 ColorOS | 单文件 JPEG(+GainMap)+MP4+私有尾 | `GCamera:MotionPhoto` + `OpCamera:*` | `Item:Length`（含私有尾） | `OpCamera` 字段、EXIF UserComment `oplus_*`、`lpex` box |
| vivo 新（X300 起） | 单文件 JPEG(+GainMap)+MP4 | `GCamera:MotionPhoto` + `VCamera:*` | `Item:Length`（含 UUID 尾盒） | `cameralbum!` 标记、两个 UUID 盒、UserComment |
| vivo 旧（≤X200） | 双文件 JPG+MP4 | 两文件尾部私有 JSON 同 ID | 文件配对 | JSON `com.android.camera.livephoto` |
| 华为非纯血鸿蒙/荣耀 | 单文件 JPEG/HEIC+MP4+60B 尾标 | 尾标 `LIVE_<n>`（通常无 Motion XMP） | 尾标反推 | 60 字节尾标；荣耀另有 uuid/EIS 数据 |
| 华为纯血鸿蒙 | 双文件（静图+配对视频） | 系统媒体库资产类型 | 文件配对 | 【未验证】细节 |

主要社区来源（均为真机样张逆向类文章/工具，2026-12-28 抓取）：
- https://blog.ylin314.cn/ed03bbfe818d/ （小米/OPPO/vivo 新/华为荣耀四家布局）
- https://lengxiqwq.com/posts/%E5%AE%9E%E5%86%B5%E7%85%A7%E7%89%87%E5%88%B0%E5%BA%95%E6%98%AF%E4%BB%80%E4%B9%88%E4%B8%BA%E4%BB%80%E4%B9%88%E6%8D%A2%E4%B8%AA%E6%89%8B%E6%9C%BA%E5%B0%B1%E5%8F%AF%E8%83%BD%E6%89%93%E4%B8%8D%E5%BC%80/ （厂商协议断层总览）
- https://github.com/zsz-of/Z-LC （多品牌互转工具的格式表；GPL-3.0，只可参考格式事实，不可抄代码进非 GPL 项目）
- https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md （三星 SEF 实测）

### 3.1 三星 Motion Photo【社区实测】

- JPEG 形态三段：`[JPEG][MotionPhoto_Data 块][内嵌 MP4][SEF trailer]`。`MotionPhoto_Data` 是 SEF 记录名，记录结构 `id(4) | nameLength(4, LE) | name | payload`，MP4 紧跟记录名之后（标记后 16 字节处起为 MP4，`+4` 处验 `ftyp`）。
- SEF footer 在文件最末：`SEFH | version(107) | count | [id | offsetBack | length]… | indexLength | SEFT`，索引记录每块距 `SEFH` 的回退偏移。生成三星兼容文件时两块足够：`MotionPhoto_Data`（视频本体）+ `MotionPhoto_Version`（值 `mpv3`）。
- 现行 Galaxy **同时写 Google XMP**：Container 中 Primary 项 `Item:Padding`=视频前 SEF 记录字节数（典型 24 = id+nameLength+name），MotionPhoto 项 `Item:Length` 从 EOF 倒数、**包含 SEF footer**，所以按 XMP 切出的「视频」尾部多几十字节，播放器一般忽略，精确提取应走 box 链定界。
- HEIC 形态：视频进顶层 `mpvd` box，SEF trailer 进 `mpvd` 内的 `sefd` box，`MotionPhoto_Data` 变成 12 字节指针（`mpv2` + 视频绝对偏移 + 长度），Primary `Item:Padding`=8。
- 识别条件：三星相册读 SEF；Google Photos 读 XMP。只写 XMP 的通用 `.MP.jpg` 在三星相册可能只显示静图【未验证，机型/版本相关】，要保三星相册识别需补 SEF。
- 参考：https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md （2026-12-28）
- 参考：https://git.lerch.org/lobo/shoebox/src/branch/master/DESIGN.md （2026-12-28，Galaxy S23+ 样张逐字节布局）

### 3.2 小米【社区实测】

- 最接近 Google 规范：XMP 全部用 Google 字段（`GCamera:MotionPhoto="1"`、`MotionPhotoVersion="1"`、`MotionPhotoPresentationTimestampUs`、Container 目录含 Primary/GainMap/MotionPhoto 项），无私有命名空间。新机型走 MotionPhoto 容器，老机型走 MicroVideo 字段。
- 另有工具称小米文件带双套 XMP 标签（MotionPhoto+MicroVideo 同时写）及 EXIF tag `0x8897`；该 tag 含义【未验证】，生成时双写 XMP 字段即可，不必写 `0x8897`。
- 识别条件：小米相册认标准 Google V2 结构，通用 `.MP.jpg` 即可被识别播放（多源一致）；这也是「安卓通用输出」以小米/Google 为基准的原因。
- 参考：https://blog.ylin314.cn/ed03bbfe818d/ （2026-12-28）
- 参考：https://github.com/zsz-of/Z-LC （2026-12-28）

### 3.3 OPPO / 一加（OLive Photo）【社区实测】

- 基础 = Google 结构 + 私有命名空间 `OpCamera`（`http://ns.oplus.com/photos/1.0/camera/`），关键字段：`OpCamera:OLivePhotoVersion="2"`、`OpCamera:MotionPhotoOwner="oplus"`、`OpCamera:VideoLength`（纯 MP4 长度）、`OpCamera:MotionPhotoPrimaryPresentationTimestampUs`（与 GCamera 封面戳双写）。
- Container 的 MotionPhoto 项 `Item:Length` = MP4 + OLive 私有尾数据总长（大于 `OpCamera:VideoLength`）；Primary 项要求带 `Item:Length="0" Item:Padding="0"`。
- **相册白名单**：ColorOS 新图库除 XMP 外还校验 EXIF `UserComment` 须为 `oplus_*` 形式才给动态识别；私有尾数据本身可不写（实测可播），但 XMP+EXIF 标记要齐。另有工具称 MP4 `moov` 内含 `lpex` box【未验证是否必需】。
- 导出/分享：文件本身是单文件，原图发送可带走视频；经微信等渠道压缩转发则动态丢失（见 §5）。
- 参考：https://blog.ylin314.cn/ed03bbfe818d/ （2026-12-28）
- 参考：https://lengxiqwq.com/posts/%E5%AE%9E%E5%86%B5%E7%85%A7%E7%89%87%E5%88%B0%E5%BA%95%E6%98%AF%E4%BB%80%E4%B9%88%E4%B8%BA%E4%BB%80%E4%B9%88%E6%8D%A2%E4%B8%AA%E6%89%8B%E6%9C%BA%E5%B0%B1%E5%8F%AF%E8%83%BD%E6%89%93%E4%B8%8D%E5%BC%80/ （2026-12-28）

### 3.4 vivo【社区实测】

- **旧格式（X200 及更早）**：双文件，同名 `IMG_xxx.jpg` + `IMG_xxx.mp4`，两文件尾部各有一段私有 JSON，内含同一 ID（键 `com.android.camera.livephoto`）配对，另有 `imageTime`（帧索引）/`newCoverTime`（毫秒）记封面。无标准元数据，Immich/Google Photos 不认，会变成「照片+孤立小视频」。视频可能是全范围 `yuvj420p`，部分 Windows 解码器黑屏只剩声音，互转时建议转 limited-range H.264/BT.709。
- **新格式（X300 起）**：单文件 Google 衍生结构 + 私有命名空间 `VCamera`（`http://ns.vivo.com/photos/1.0/camera/`）：`VCamera:VMotionPhotoVersion="1"`、`VCamera:VMotionPhotoSource="1"`、`VCamera:VMediaKitVersion`。视频起点前有 10 字节 `cameralbum!` 标记（不计入 `Item:Length`），MP4 后跟两个 UUID 扩展盒（计入 `Item:Length`）；相册另校验定制 `UserComment`【社区实测，具体值未验证】。私有 JSON 仍以「双尾」形式保留（`ftyp` 前一份、文件末一份）。
- 参考：https://blog.ylin314.cn/ed03bbfe818d/ （2026-12-28，新格式布局）
- 参考：https://pypi.org/project/motion-photo-bridge/0.2.4/ （2026-12-28，旧格式双文件与机型分代）

### 3.5 华为 / 荣耀【社区实测】

- 非纯血鸿蒙华为与荣耀走 OpenHarmony 旧式单文件格式：`[JPEG/HEIC 主图][完整 MP4][60 字节尾标]`，通常不依赖 MotionPhoto XMP。
- 尾标 = 3 个各 20 字节、空格补齐的 ASCII 字段：`v<版本>_f<封面帧号>`（如 `v2_f40`）、播放区间（如 `333:1000`）、`LIVE_<n>`。其中 `n = 视频字节数 + 20`（多源公式一致；个别文章表述为「与视频长度绑定」，实现以公式为准并真机校验）。
- 定位公式：`imageSize = fileSize - n - 40`；`videoOffset = imageSize`；`videoSize = n - 20`。
- 封面时刻：旧系统读尾标帧号 `v6_f29` 类字段，新系统读 MP4 内自定义键 `com.openharmony.covertime`（毫秒）【社区实测】；只写尾标可能「能播但编辑封面轴错乱」。
- 荣耀在此之上另有 MP4 内 `uuid` box（`extend_type_matrix` + EIS JSON 防抖数据）【社区实测】，互转时可丢弃（丢防抖数据不影响播放的说法【未验证】）。
- 纯血鸿蒙（HarmonyOS NEXT）改为静图+配对视频双文件、由媒体库资产类型管理；第三方 APK 把 `_LIVE.jpg` 尾标文件写进普通目录，图库未必注册为 `MOVING_PHOTO` 资产——即字节对了也可能不被相册/微信识别。
- 参考：https://blog.ylin314.cn/ed03bbfe818d/ （2026-12-28，尾标公式）
- 参考：https://github.com/siginer/DarkRoom/releases/tag/v0.5.65 （2026-12-28，尾标构造与鸿蒙注册 caveat）
- 参考：https://ext.dcloud.net.cn/plugin?id=30457 （2026-12-28，四级识别顺序：华为尾标→MicroVideoOffset→Container Item Length→ftyp 扫描）

### 3.6 导出 / 分享行为共性【社区实测】

- 单文件阵营（Google/三星/小米/OPPO/vivo 新/华为荣耀旧）：以「原图/文件」方式发送可连带视频；以图片方式经社交 App 压缩转发，XMP 与尾部视频通常被剥离，只剩静图。
- 双文件阵营（Apple/vivo 旧/纯血鸿蒙）：只发静图必然丢动态；必须成对发送或打成 `.pvt.zip`/`.livp` 包。
- 各品牌相册的「分享为视频/GIF/静图」导出会生成新文件，不保留动态封装；互转工具应始终处理原始文件字节。

---

## 4. 微信查看条件【社区实测】

- 朋友圈实况：iOS 微信 8.0.51+ 起逐步覆盖（2024-09 官宣）；安卓朋友圈实况 2025-04 起覆盖。聊天发送实况：iOS 8.0.61+，安卓 8.0.63 内测起，适配小米/OPPO/vivo/荣耀等品牌机型。发送时默认关闭实况，须在大图预览里手动打开单个照片的实况开关；接收方点大图左下角「实况」播放（含声音），可保存到系统相册。
- 参考：https://cloud.tencent.com/developer/article/2475696?policyId=1004 （2026-12-28）
- 参考：https://www.ithome.com/0/879/766.htm （2026-12-28）
- 关键推论：微信读的是**系统相册资产**（iOS 的 Live Photo 资产、安卓各品牌相册的动态照片资产）。因此本站输出的正确路径是：生成目标机型格式 → 用户保存进系统相册并确认相册里能动 → 微信选图打开实况开关。相册不认则微信无开关，文案需把这一步讲清，并提供 MP4/GIF 兜底。
- 「第三方工具生成的实况微信不认」类说法在教程站常见【未验证】：更可能的真实原因是生成文件没满足对应相册的识别条件（如 OPPO UserComment、华为资产注册、Apple UUID 不一致）。本站应以真机矩阵（iPhone/小米/OPPO/vivo/荣耀/华为各一台）验证后再写兼容承诺。

---

## 5. 开源库选型（JS/TS，许可可商用/开源复用）

只推荐许可允许商用与开源复用的；GPL 项目仅作格式事实参考，不抄代码。

| 用途 | 库 | 许可 | 说明 | 出处（2026-12-28） |
|---|---|---|---|---|
| 浏览器转码/截帧/抽封面 | ffmpeg.wasm（`@ffmpeg/ffmpeg` + `@ffmpeg/core`） | 包装层 MIT；core 随 FFmpeg 及外部库许可（LGPL/GPL 取决于构建，如含 libx264 则 GPL） | 多线程 core 需跨源隔离头 COOP/COEP；单线程 core 无此要求但慢。商用分发前须核对所用 core 构建的许可清单 | https://github.com/ffmpegwasm/ffmpeg.wasm |
| MP4/MOV box 解析、demux | mp4box.js（`mp4box`） | BSD-3-Clause | GPAC 出品，解析/分段强；写自定义 box（meta/mebx）仍建议自研字节级构造 | https://github.com/gpac/mp4box.js （经搜索结果核实许可，见下） |
| 媒体读写/转封装（WebCodecs） | Mediabunny | MPL-2.0（弱 copyleft，允许闭源商用，改其文件需开源该文件） | 纯 TS 零依赖，读写 MP4/MOV/WebM，可作 ffmpeg.wasm 的轻量替代/补充 | https://github.com/Vanilagy/mediabunny |
| MP4 mux（WebCodecs 编码后封装） | mp4-muxer | MIT | 与 Mediabunny 同作者；只 mux 不 demux | https://github.com/Vanilagy/mp4-muxer （经第三方 notices 核实，见下） |
| EXIF/XMP 读取 | exifr | MIT | 只读；读 JPEG/HEIC 的 EXIF、XMP、GPS 等，适合做输入探测 | http://github.com:443/MikeKovarik/exifr |
| EXIF 写入 | piexifjs | MIT | 可读写 EXIF 并插入 JPEG；但对 Apple MakerNote 这类厂商私有块支持有限，写 `0x0011` 建议自研字节构造后整体替换 MakerNote，避免其重排 IFD 破坏偏移 | https://piexifjs.readthedocs.io/en/latest/about.html |
| XMP/XML 解析 | fast-xml-parser | MIT | 解析 Container 目录够用；生成 XMP 建议用自研模板字符串（属性顺序/命名空间可控），不要依赖 XML 序列化器 | https://github.com/NaturalIntelligence/fast-xml-parser |
| ZIP 打包（.pvt.zip/.livp） | JSZip | MIT 或 GPL-3.0 双许可（选用 MIT） | 浏览器端打包配对文件 | https://github.com/Stuk/jszip （经许可清单核实，见下） |
| Motion Photo 参考实现（非 JS） | googleinterns/libmphoto、motion-photos-filereader | Apache-2.0 | C++/参考代码，适合核对规范细节与测试向量，不直接进浏览器包 | https://github.com/googleinterns/motion-photos-filereader/ |

许可核实补充来源（2026-12-28）：
- mp4box.js BSD-3-Clause：https://github.com/donacgreece/edituno/blob/HEAD/THIRD_PARTY_NOTICES.md
- mp4-muxer MIT / Mediabunny MPL-2.0：https://github.com/donacgreece/edituno/blob/HEAD/THIRD_PARTY_NOTICES.md
- JSZip 双许可选 MIT、fast-xml-parser MIT：https://toolscoffeetime.com/assets/vendor/LICENSES.txt
- libmphoto Apache-2.0：https://deepwiki.com/googleinterns/libmphoto

**不推荐直接复用**：Z-LC（GPL-3.0-or-later，https://github.com/zsz-of/Z-LC ，2026-12-28）等 GPL 互转工具的代码；许可未明的社区工具代码。格式字段名、偏移公式属于事实信息，可按本文自研实现。

自研部分（无合适现成库，必须自己写字节级代码）：
- JPEG marker 走查与 APP1 段增删替换（EXIF/XMP）；
- Apple MakerNote 构造（tag `0x0011`）与解析；
- MOV `moov/meta`（keys/ilst）与 mebx still-image-time 轨道构造；
- Samsung SEF、华为/荣耀 60B 尾标、OPPO/vivo 私有字段构造；
- ISO-BMFF box 链走查定界（视频真实起止）。

---

## 6. 互转矩阵技术要点

### 6.0 中间表示（IR）

所有输入先解析为统一 IR，所有输出从 IR 构造，避免 N×N 直连：

```
IR = {
  still: { bytes, mime: image/jpeg|image/heic, width, height, orientation,
           exifApp1?, xmp?, gainMap?: {bytes, length} },
  video: { bytes, container: mp4|mov, codec: avc|hevc|av1, hasAudio,
           durationUs, width, height, rotation },
  coverTimeUs: number | -1,   // 封面帧在视频中的呈现时刻，微秒
  sourceBrand: apple|google|samsung|xiaomi|oppo|vivo-new|vivo-old|huawei|honor|plain-video
}
```

原则：静图/视频字节默认原样透传；仅当目标不接受编码（如目标浏览器/微信端 HEVC 不可播、输入为 WebM/VP9、vivo 旧全范围色彩、旋转需烘焙）时才用 ffmpeg.wasm 转 H.264 + AAC 并抽封面帧。

### 6.1 输入解析（每种如何拆）

通用顺序（单文件 JPEG）：走 JPEG marker 定主图 EOI → 读 EXIF/XMP APP1 → 按「华为尾标 → Container Item:Length → MicroVideoOffset → 厂商标记（MotionPhoto_Data / cameralbum!）→ ftyp 扫描」逐级定位视频 → box 链定界视频真实结束 → 剩余尾字节识别厂商尾数据并记录（转换时丢弃或按目标重建）。

| 输入 | 判定 | 静图提取 | 视频提取 | coverTimeUs |
|---|---|---|---|---|
| Apple Live（JPG/HEIC+MOV、.pvt.zip、.livp） | MakerNote `0x0011` 与 MOV content.identifier 相同 | 静图文件原样（HEIC 需解码时另行转 JPEG 并重写 MakerNote） | MOV 原样；转安卓时 remux/转码为 MP4（去 mebx 轨、改 ftyp 品牌） | mebx 轨道 elst empty edit 时长 / timescale ×1e6；无轨道=-1 |
| Google/小米 Motion Photo | `GCamera:MotionPhoto=1` 或 `MicroVideo=1` | EOI 前字节（含 GainMap 项时按 Container 切分主图/GainMap） | §2.6 公式，box 链定界 | `MotionPhotoPresentationTimestampUs` 或 `MicroVideoPresentationTimestampUs` |
| 三星 | `MotionPhoto_Data` 标记或 SEF footer `SEFT` 结尾 | EOI 前字节 | 标记后 MP4，box 链定界（排除 SEF footer）；HEIC 走 `mpvd` | XMP 封面戳，无则 -1 |
| OPPO | `OpCamera:*` 存在 | 同 Google（保留 GainMap） | 起点=fileSize−Item:Length；长度取 `OpCamera:VideoLength` 或 box 链定界（排除私有尾） | `MotionPhotoPresentationTimestampUs` |
| vivo 新 | `VCamera:*` 存在 | 同 Google | 起点=fileSize−Item:Length（起点前 10B `cameralbum!` 不计）；box 链定界排除 UUID 尾盒 | 同 Google |
| vivo 旧 | 双文件尾部 JSON 同 `com.android.camera.livephoto` ID，或同名 JPG+MP4 且视频 ≤10s | JPG 原样（剥尾部 JSON【未验证是否必需】） | MP4 原样（注意全范围色彩转码） | JSON `newCoverTime`(ms)×1000 或 `imageTime` 帧号换算 |
| 华为/荣耀 | 尾标 `LIVE_<n>` 且公式自洽 | 前 `imageSize` 字节 | `videoOffset=imageSize`，长 `n−20`，box 链复核 | 尾标帧号 / fps，或 MP4 `com.openharmony.covertime`(ms)×1000 |
| 普通视频 MP4/MOV/WebM | 无动态标记 | ffmpeg 截取封面帧（默认中点或用户选帧）编码 JPEG | ffmpeg 截 3 秒（封面帧前后各半或用户选段），转 H.264/AAC | 封面帧在截取片段内的时刻 |

### 6.2 输出构造（每种如何拼）

#### A. Apple Live Photo（`.pvt.zip`）

1. 生成新 UUID（大写，`crypto.randomUUID().toUpperCase()`）。
2. 静图 JPEG：构造/替换 EXIF APP1 中的 Apple MakerNote——`"Apple iOS\0"` + 版本/字节序标记 + IFD（至少 tag `0x0011`，ASCII，count=37，UUID+`\0`，value offset 相对 MakerNote 起始）；保留原 EXIF 其他字段时做字节级手术，不要整图重编码。`Make` 不必写 Apple【社区实测】。
3. 视频 MOV：H.264/HEVC + 可选 AAC，`ftyp` 品牌 `qt  `；在 `moov` 下写入 QuickTime 风格 `meta`（无 version/flags）：`hdlr(mdta)` + `keys`（`com.apple.quicktime.content.identifier`，建议连带 `live-photo.auto`、`full-frame-rate-playback-intent`）+ `ilst`（data type=1 UTF-8 UUID）。**禁止**写到 `moov/udta/meta`。
4. still-image-time 轨道：新增 `trak`，`stsd` sample entry `mebx` 且 keys 声明 `com.apple.quicktime.still-image-time`；单 sample 值 `-1`；`elst` = [empty edit: duration=round(coverTimeUs/1e6×movieTimescale), media_time=-1] + [media edit: duration=1, media_time=0]；`tref/cdsc` 指向视频轨。coverTimeUs=-1 时取时长一半。
5. 打包：`<name>.pvt/<name>.JPG` + `<name>.pvt/<name>.MOV` + `<name>.pvt/metadata.plist`（`PFVideoComplementMetadataVersionKey="1"`）→ ZIP 为 `<name>.pvt.zip`；同时提供 JPG+MOV 双文件直下（iOS 文件 App 同选保存）。

#### B. 安卓通用 Motion Photo（`.MP.jpg`，Google/小米基准）

1. 静图 JPEG（保留/重建 EXIF APP1 在前），写入 XMP APP1（`http://ns.adobe.com/xap/1.0/\0` + XML），字段双写新旧两套：
   - `GCamera:MotionPhoto="1"`、`GCamera:MotionPhotoVersion="1"`、`GCamera:MotionPhotoPresentationTimestampUs="<coverTimeUs>"`
   - `GCamera:MicroVideo="1"`、`GCamera:MicroVideoVersion="1"`、`GCamera:MicroVideoOffset="<videoLen>"`、`GCamera:MicroVideoPresentationTimestampUs="<coverTimeUs>"`
   - `Container:Directory`：Primary（`image/jpeg`, Length=0, Padding=0）→ [GainMap（`image/jpeg`, Length=gainMapLen）] → MotionPhoto（`video/mp4`, Length=videoLen）
   - 命名空间 URI：GCamera=`http://ns.google.com/photos/1.0/camera/`，Container=`http://ns.google.com/photos/1.0/container/`，Item=`http://ns.google.com/photos/1.0/container/item/`
2. 拼接顺序：`[JPEG 主图(含 EXIF+XMP)][GainMap 字节?][MP4 字节]`，视频后无任何尾字节（满足规范「MotionPhoto 项在文件末尾」）。
3. 文件名以 `MP.jpg` 结尾，如 `<name>MP.jpg`。
4. 校验：`fileSize − videoLen` 处 +4 为 `ftyp`；XMP 段长 <65533。

#### C. 三星兼容（在 B 基础上叠加 SEF）【社区实测，未真机验证前标注实验性】

1. 布局：`[JPEG][SEF 记录区: MotionPhoto_Data 记录头(24B: id+nameLength+name)][MP4][MotionPhoto_Version 记录(值 mpv3)][SEF footer]`。
2. XMP 中 Primary `Item:Padding=24`（视频前记录头字节数），MotionPhoto `Item:Length = MP4长 + 其后 SEF 字节数`（从 EOF 倒数口径），`MicroVideoOffset` 同口径【未验证三星是否读旧字段】。
3. SEF footer：`SEFH | version=107 | count | 每块 [id | offsetBack(距 SEFH) | length] | indexLength | SEFT`，整数小端【社区实测】。

#### D. OPPO 兼容（在 B 基础上叠加）【社区实测】

1. XMP 增加 `xmlns:OpCamera="http://ns.oplus.com/photos/1.0/camera/"` 与 `OpCamera:OLivePhotoVersion="2"`、`OpCamera:MotionPhotoOwner="oplus"`、`OpCamera:VideoLength="<videoLen>"`、`OpCamera:MotionPhotoPrimaryPresentationTimestampUs="<coverTimeUs>"`。
2. EXIF `UserComment` 写 `oplus_*` 形式标记（具体后缀【未验证】，需真机样张确认后定版）。
3. 不写 OLive 私有尾数据时 `Item:Length=videoLen`；Primary 项带 `Length="0" Padding="0"`。

#### E. vivo 新格式兼容（在 B 基础上叠加）【社区实测，实验性】

1. XMP 增加 `xmlns:VCamera="http://ns.vivo.com/photos/1.0/camera/"` 与 `VCamera:VMotionPhotoVersion="1"`、`VCamera:VMotionPhotoSource="1"`、`VCamera:VMediaKitVersion="1.0.0.5"`（示例值）。
2. 拼接：`[JPEG][GainMap?][cameralbum! 10B][MP4][UUID 盒×2]`，`Item:Length = videoLen + UUID盒总长`（不含 `cameralbum!`）。UUID 盒内部结构【未验证】，无真机样张前不要承诺 vivo 相册识别；通用 `.MP.jpg` 在 vivo 上能否被微信识别同样需真机验证。

#### F. 华为/荣耀兼容（尾标封装）【社区实测】

1. 拼接：`[JPEG][MP4][60B 尾标]`，尾标三字段各 20B 空格补齐：`v2_f<封面帧号>`、`<起始ms>:<结束ms>`（如 `333:1000`，语义【未验证】，按样张仿写）、`LIVE_<videoLen+20>`。
2. 文件名建议 `<name>_LIVE.jpg`【社区实测】。
3. caveat：纯血鸿蒙图库资产注册问题（§3.5），输出页须提示「相册里能动再发微信」。

#### G. 兜底输出

- MP4（3 秒 H.264/AAC）：所有渠道可播，微信以视频发送。
- GIF：封面段抽帧生成，体积大、画质差，仅作最后兜底。
- 静图 JPG：剥离动态的干净封面。

### 6.3 转换矩阵（行=输入，列=输出；●=字节透传为主，◐=需 remux/改封装，○=需转码）

| 输入 \ 输出 | Apple .pvt.zip | 安卓通用 .MP.jpg | 三星/OPPO/vivo/华为品牌版 | MP4/GIF |
|---|---|---|---|---|
| Apple Live | ● 换/保 UUID 重打包 | ◐ MOV→MP4 remux（HEVC 时视目标○）+ 写 XMP | ◐ 同左 + 品牌标记 | ◐/○ |
| Google/小米 | ◐ MP4→MOV + UUID 双写 + mebx | ● 重写 XMP | ◐ 叠加品牌标记 | ● 抽视频 |
| 三星 | ◐ 剥 SEF 后同上 | ● 剥 SEF、重写 XMP | ◐ | ● |
| OPPO/vivo 新 | ◐ 剥私有尾后同上 | ● 剥私有标记、重写 XMP | ◐ | ● |
| vivo 旧双文件 | ◐ 配对后同上（色彩○） | ◐ 合并写 XMP（色彩○） | ◐ | ● |
| 华为/荣耀 | ◐ 剥尾标后同上 | ● 剥尾标、写 XMP | ◐ | ● |
| 普通视频 | ○ 截 3s + 抽封面 + 全套构造 | ○ 同左 + XMP 拼接 | ○ | ○ |

### 6.4 关键校验清单（生成后自检，任一失败不交付）

1. JPEG：marker 走查到 EOI，APP1 段长合法，EXIF/XMP 可解析。
2. Apple：MakerNote `0x0011` == MOV content.identifier（逐字符）；`moov/meta` 位置正确（非 `udta/meta`）；mebx 轨道存在且 elst 封面时刻在视频时长内。
3. Motion Photo：`MotionPhoto=1`；`fileSize − Item:Length`（或含尾口径）+4 处为 `ftyp`；box 链走完与声明长度一致；封面戳在 `[0, durationUs]` 内（或 -1）。
4. 视频：单视频轨（+可选音频），H.264 优先，旋转标记与静图 orientation 一致，时长约 3 秒（过长相册/微信可能截断【未验证上限】）。
5. 文件名：安卓 `.MP.jpg` 结尾；Apple 包内同名 JPG/MOV。

### 6.5 已知坑汇总

- `rfind(FF D9)` 找 JPEG 结尾必错（视频内伪 EOI）；必须走 marker（SOS 后为熵编码数据，按 JPEG 规则跳过）。
- GainMap/Ultra HDR：丢弃 GainMap 会丢 HDR；保留时 Container 顺序与 Length 必须同步修正，静图重编码则 GainMap 失效。
- HEIC 输入：浏览器解码支持差，静图转 JPEG 时 EXIF/MakerNote/XMP 都要重建；HEIC Motion Photo 的 `mpvd` 封装与 JPEG 路径完全不同，V1 建议只输出 JPEG 路径。
- HEVC 视频：iPhone/多数安卓相册可播，但部分浏览器与 Windows 不可播；本站预览与微信兜底需 H.264 版本。
- XMP 前缀别名（Camera/GCamera、Container/GContainer）解析按 URI，生成固定用 GCamera/Container/Item。
- 封面戳单位：Google 微秒、华为 covertime 毫秒、Apple elst tick（除 timescale）、vivo newCoverTime 毫秒，互转时统一到 IR 的微秒。
- 隐私：EXIF GPS 等字段透传与否应给用户选项，默认建议剥离 GPS。

---

## 7. 未验证清单（落地前真机矩阵必测）

1. still-image-time 轨道对各 iOS 版本相册导入、微信实况开关的必需性。
2. 通用 `.MP.jpg` 在三星/OPPO/vivo/荣耀/华为相册与微信中的识别率；品牌叠加标记（SEF、UserComment 具体值、VCamera UUID 盒、华为尾标区间字段语义）的最小必需集。
3. 小米 EXIF `0x8897`、OPPO `lpex` box 的作用与必需性。
4. 纯血鸿蒙双文件配对细节与第三方文件进图库的注册路径。
5. 微信对第三方生成实况的实际识别（相册能动 ⇒ 微信能发是否恒成立）、时长/分辨率/体积上限。
6. ffmpeg.wasm 所选 core 构建的完整许可清单（LGPL/GPL 边界）。

## 8. 参考来源索引（全部抓取于 2026-12-28）

- Android 官方规范：https://developer.android.com/media/platform/motion-photo-format
- ExifTool Apple tag 表：https://exiftool.org/TagNames/Apple.html
- Apple Live 结构（社区）：https://findutils.com/blog/how-live-photos-work-heic-mov-and-the-content-identifier-that-pairs-them/ ；https://getlivephoto.com/blog/live-photo-file-format-content-identifier ；https://github.com/LimitPoint/LivePhoto ；https://issues.apache.org/jira/browse/TIKA-4777?page=com.atlassian.jira.plugin.system.issuetabpanels%3Acomment-tabpanel&focusedCommentId=18095262
- 三星 SEF / 互转实测：https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md ；https://git.lerch.org/lobo/shoebox/src/branch/master/DESIGN.md
- 国内厂商布局：https://blog.ylin314.cn/ed03bbfe818d/ ；https://lengxiqwq.com/posts/%E5%AE%9E%E5%86%B5%E7%85%A7%E7%89%87%E5%88%B0%E5%BA%95%E6%98%AF%E4%BB%80%E4%B9%88%E4%B8%BA%E4%BB%80%E4%B9%88%E6%8D%A2%E4%B8%AA%E6%89%8B%E6%9C%BA%E5%B0%B1%E5%8F%AF%E8%83%BD%E6%89%93%E4%B8%8D%E5%BC%80/ ；https://github.com/zsz-of/Z-LC ；https://pypi.org/project/motion-photo-bridge/0.2.4/ ；https://github.com/siginer/DarkRoom/releases/tag/v0.5.65 ；https://ext.dcloud.net.cn/plugin?id=30457
- 微信实况：https://cloud.tencent.com/developer/article/2475696?policyId=1004 ；https://www.ithome.com/0/879/766.htm
- 库与许可：https://github.com/ffmpegwasm/ffmpeg.wasm ；https://github.com/Vanilagy/mediabunny ；http://github.com:443/MikeKovarik/exifr ；https://piexifjs.readthedocs.io/en/latest/about.html ；https://github.com/NaturalIntelligence/fast-xml-parser ；https://github.com/googleinterns/motion-photos-filereader/ ；https://deepwiki.com/googleinterns/libmphoto/7.1-motion-photo-format


---

# 微信动态照片支持现状 + ffmpeg / ffmpeg.wasm 能力边界

> 调研日期 / 抓取日期：2026-12-28。参考站 videotolive.app/zh 仅作功能参考，未复制其代码、文案或素材。
>
> **证据分级（全文通用）**
> - **【官方/规范证实】**：微信官方公众号「微信派」官宣经多家媒体转述、Apple/FFmpeg 官方文档或 changelog、厂商官方宣布。注意：微信极少公布永久规格，官宣只证明「该版本起逐步覆盖」，不等于全量、不限机型。
> - **【社区实测】**：IT之家等媒体实测/内测观察、开发者真机逆向、第三方基准测试。版本、机型、灰度账号不同结果可能不同。
> - **【未验证】**：单一来源、来源互相冲突、或由原理推断但未真机跑过。**不得写成产品承诺**，上线文案须标注「需真机验证 / 以微信实际版本为准」。

---

## 1. 微信 iOS：Live Photo（实况照片）

### 1.1 朋友圈发 Live Photo

- 【官方/规范证实】2024-09-19「微信派」官宣朋友圈支持发布 iPhone 实况照片，**iOS 版微信 8.0.51 及以上逐步覆盖**；从相册选择发布，包含动态画面和声音，可关闭实况效果，支持静态与实况混合发布，发布后图片带实况圈圈标识、点击可动。抓取日期 2026-12-28，来源：https://www.cnbeta.com.tw/articles/tech/1446360.htm ；https://android.ithome.com/archiver/796/951.htm ；https://m.chinaz.com/2024/0920/1643576.shtml
- 【社区实测】后续报道称 8.0.52 正式版已可发；早期有「更新了但账号未被覆盖、仍发不了」的灰度现象，不要向用户承诺「升到某版本必有」。抓取日期 2026-12-28，来源：https://m.chinaz.com/2024/0920/1643576.shtml ；http://m.gz.bendibao.com/news/353789.html
- 【未验证】**朋友圈实况时长上限无官方公布值。** 社区说法互相冲突：一说约 3.9 秒、一说已放宽到约 4.9 秒、超过约 5 秒按静态发；也有实测总结称朋友圈仍按约 3 秒处理、6 秒实况大概率被截短。iPhone 相机原生实况约 3 秒（快门前后各约 1.5 秒）通常能通过。抓取日期 2026-12-28，来源：https://rm.aiabus.com/post/949.html ；https://ip.net.coffee/ai/news/20261211x.html ；https://beavery.savetimefor.fun/zh-TW/blog/send-live-photos-on-wechat-and-social-media
  - **产品含义**：生成 Live Photo 时默认截 **≤3 秒**，这是目前兼容性最稳的长度；3–5 秒只能标「可能变静态，需真机验证」，不要承诺。

### 1.2 聊天发送 Live Photo（存相册后从相册发送）

- 【社区实测】2025 年 7 月起，**iOS 微信 8.0.61 及以上**支持聊天发送实况图片：对话框「+」→「照片」选择实况照片发送；接收方点开大图后点左下角「实况」按钮看完整动态+声音，并可保存到系统相册。此为 IT之家报道口径，非微信公开规格文档。抓取日期 2026-12-28，来源：https://www.ithome.com/0/879/766.htm
- 【社区实测】发送时实况开关**默认关闭**，须进大图预览手动开启单个照片的实况开关；关闭则以静态照片发送。部分教程称弹窗提示「打开单个照片上的实况开关，发送后将包含动态画面和声音」即代表账号已解锁。抓取日期 2026-12-28，来源：https://www.ithome.com/0/879/766.htm ；https://www.jianlu365.com/info/6270.html
- 【未验证】第三方工具生成的「伪实况」能否被微信识别：有教程称「非 iPhone 原生相机拍摄、第三方剪辑生成的实况不支持发送」，但这与各类视频转实况工具的宣称冲突，且微信未公布校验规则。**本站生成的 Live Photo 能否在微信聊天/朋友圈保留动态，必须真机验证后才能宣传**（见 §6 清单）。抓取日期 2026-12-28，来源：https://www.jianlu365.com/info/6270.html
- 【未验证】**以「文件」方式发送**（「+」→文件，或把 JPG+MOV 分别发文件）：未找到微信官方或可靠实测证明文件通道会把配对文件识别为实况。原理上文件通道是原样传输单个文件，接收方大概率只得到两个独立文件、不会自动配对播放。产品文案应写「请先存入系统相册，再从相册选择发送，并手动打开实况开关」，不要写「发文件也能保留实况」。抓取日期 2026-12-28，无直接来源（缺证即标未验证）。

### 1.3 接收方查看方式

- 【社区实测】聊天：点开大图 → 点左下角「实况」按钮播放动态+声音，可存回系统相册。朋友圈：图片带实况圈圈标识，点击打开后动起来。抓取日期 2026-12-28，来源：https://www.ithome.com/0/879/766.htm ；https://www.cnbeta.com.tw/articles/tech/1446360.htm
- 【社区实测】跨平台接收不一致：早期教程称安卓/鸿蒙收到 iOS 实况只能看静态图；但 2025 年下半年安卓端已陆续支持收发（见 §2），结果取决于接收方微信版本、机型与灰度。不要承诺「对方一定能看到动态」。抓取日期 2026-12-28，来源：https://www.jianlu365.com/info/6270.html ；https://www.ithome.com/0/879/766.htm

---

## 2. 微信 Android：动态照片 / Motion Photo

### 2.1 朋友圈

- 【官方/规范证实】2025 年 4 月微信官宣安卓手机可在朋友圈发布实况照片；vivo、小米、荣耀、OPPO、真我、一加等主流品牌多款机型开启推送，更多机型陆续接入。**是「品牌/机型适配 + 分批推送」，不是所有安卓机一夜全量。** 抓取日期 2026-12-28，来源：https://www.chinaz.com/feed/0424/1682367.shtml ；https://www.ithome.com/0/879/766.htm
- 【社区实测】发布后朋友圈图片呈动态圈圈标识，点击左下角标识查看动态。抓取日期 2026-12-28，来源：https://www.chinaz.com/feed/0424/1682367.shtml

### 2.2 聊天

- 【社区实测】2025-09-02 微信安卓 **8.0.63 内测版**新增聊天发送 LivePhoto 实况照片，适配小米、OPPO、vivo、荣耀等品牌；发送时实况开关默认关闭，须进大图预览手动开启，开启后含动态+声音，关闭则静态发送。抓取日期 2026-12-28，来源：https://www.ithome.com/0/879/766.htm
- 【官方/规范证实（厂商侧）】2025-12-04 OPPO ColorOS 宣布支持微信聊天框收发实况照片，需 **ColorOS 15 及以上 + 微信 8.0.65 及以上**，适配机型列举了 OPPO Find X9 系列、Reno15 系列、一加 15、一加 Ace 6 等；评论区称其他安卓机型亦有支持（后者为社区反馈）。抓取日期 2026-12-28，来源：https://www.sydneytoday.com/content-50005041770
- 【社区实测】2025-11-29 荣耀社区称安卓微信 8.0.66 内测「灰度支持聊天发送实况照片（部分账号灰度、非全量）」，接收端默认不播放、点左下角「实况」播放，且不能设默认静音。抓取日期 2026-12-28，来源：https://club.honor.com/cn/thread-29876530-1-1.html
- 【社区实测】时间线汇总（ZNDS 2026 年综述）：微信 2024-09 iOS 朋友圈可发；2025-04 安卓朋友圈可发；2025-07 iOS 聊天可发；2025-12 多家安卓品牌宣布聊天可收发；鸿蒙版聊天更晚灰度。中间出现过安卓内测上线又撤回的反复。抓取日期 2026-12-28，来源：https://news.znds.com/article/70074.html

### 2.3 会不会被压成静态图

- 【社区实测】以下情况会变静态：①发送时没手动打开实况开关（默认关）；②机型/系统/微信版本未适配或账号未灰度；③实况时长超过平台阈值（阈值未官方公布，见 §1.1）；④文件不是该品牌相册认得的动态照片格式（各家格式不互通，如 Google Motion Photo 是 JPEG 后接 MP4、三星有 SEF trailer、苹果是 JPG/HEIC+MOV 配对，互发容易不动）。抓取日期 2026-12-28，来源：https://www.ithome.com/0/879/766.htm ；https://news.znds.com/article/70074.html ；https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md
- 【未验证】本站生成的安卓动态照片（.MP.jpg 等）能否被各品牌相册识别、再被微信识别为实况，**无通用保证**，须按品牌逐一真机验证（小米/OPPO/vivo/荣耀/三星/Pixel 分开测）。微信识别的到底是系统相册的实况标记还是文件内 XMP/标记，公开资料未说明。

---

## 3. 微信 MP4 与 GIF

### 3.1 MP4：聊天

- 【社区实测】聊天窗口直接发相册视频，约 **25 MB** 是明显分界：超过会被明显压缩或受限（不同版本略有浮动）；改走「文件」发送上限约 **1 GB**、原样传输不转码，但对方收到的是文件、需下载观看。视频消息没有图片的「原图」选项。抓取日期 2026-12-28，来源：https://jpgtomp4.com/zh-cn/blog/compress-video-to-25mb-guide/ ；https://so.ijianji.com/pages/?id=702 ；https://www.ruaktv.cn/news/3227990.html
- 【社区实测】个人微信单文件上限约 1 GB，超限弹窗「发送的文件大小不能超过1GB」。抓取日期 2026-12-28，来源：https://developer.cloud.tencent.cn/article/2789817
- 对本站的含义：3 秒左右的动态照片转 MP4 通常只有几 MB，远低于 25 MB，聊天直发无体积压力；主要风险是编码兼容（见 §3.3），不是大小。

### 3.2 MP4：朋友圈（时长说法冲突，须谨慎）

- 【未验证】朋友圈视频时长上限公开说法**互相冲突**：一说直接发 ≤30 秒、超了强制裁剪、长视频走视频号转发或收藏笔记（≤5 分钟）；一说 2025 年 3 月起可直发 ≤5 分钟；一说 2024-09 iOS 8.0.51 起从 1 分钟放宽到 5 分钟灰度。微信未公布永久规格，且灰度/版本差异大。抓取日期 2026-12-28，来源：https://www.qijiku.com/weixin-pengyouquan-changshipin/ ；https://toolisland.top/en/video-tools/guide/wechat-video-format ；https://www.ckwie.com/10742.html ；https://allplatforms.io/wechat/
  - **产品含义**：本站输出是约 3 秒短片，无论按 30 秒还是 5 分钟口径都安全；文案不要写死朋友圈时长上限，只写「短视频可直接发朋友圈，长视频以微信实际提示为准」。
- 【社区实测】朋友圈会对视频二次压缩，1080p 常被压到约 720p；预先压到合适参数再发，观感反而更稳。抓取日期 2026-12-28，来源：https://toolisland.top/en/video-tools/guide/wechat-video-format

### 3.3 MP4 兼容参数建议

- 【社区实测】MP4 是朋友圈/聊天兼容性最好的容器，MOV 一般能发但兼容性弱于 MP4；H.264 视频 + AAC 音频、25–30 fps 是常见推荐。抓取日期 2026-12-28，来源：https://toolisland.top/en/video-tools/guide/wechat-video-format ；https://www.rlut.cn/news/wei-xin-ying-xiao-hao-da-kai-shi-pin-de-shi-yong-ji-qiao-yu-chang-jian-wen-ti-jie-da.html ；https://www.cnblogs.com/tu-pian-chu/p/22498278
- 【未验证】微信对 HEVC/H.265、10-bit、HDR、非常规帧率/色域的具体转码或拒绝规则无官方文档；个别来源称 H.264 High Profile 在部分安卓机有兼容问题、建议 Main Profile，此说单一来源、未交叉验证。抓取日期 2026-12-28，来源：https://blog.csdn.net/weixin_29213525/article/details/172289839
- **本站建议输出参数（工程建议，非微信官方规格）**：
  - 容器 MP4，`+faststart`（moov 前置，利于边下边播）；
  - 视频 H.264、`yuv420p`、8-bit、BT.709、SAR 1:1、≤30 fps、长边 ≤1920（竖屏 1080×1920 内），码率约 2–5 Mbps（3 秒约 0.75–1.9 MB），CRF 模式可用 20–23 + 码率上限兜底；
  - 音频 AAC-LC、44.1/48 kHz、双声道或单声道、96–128 kbps；无声音素材可输出静音轨或无音频轨——【未验证】无音频轨 MP4 在微信各端的表现，建议默认带一条静音 AAC 轨更稳妥，待真机验证；
  - 避免 HEVC 直出给微信（安卓老机型/微信转码不可控），HEVC 源应转 H.264。

### 3.4 GIF：聊天与朋友圈

- 【社区实测】**朋友圈不支持 GIF 直接播放**，发 GIF 会被取首帧变静态图；想在朋友圈动起来须转 MP4 视频或发实况照片。聊天窗口支持 GIF 播放。抓取日期 2026-12-28，来源：https://www.cnblogs.com/tu-pian-chu/p/22498278 ；https://www.laladown.com/a/93.html
- 【未验证】聊天 GIF 大小/尺寸上限说法冲突：一说约 2 MB 上限、超 1 MB 即可能被标记、表情包建议 500 KB–1 MB 且约 240×240；一说单张建议 ≤10 MB。微信无官方公布值，且可能随版本变化。抓取日期 2026-12-28，来源：https://blog.csdn.net/weixin_30898555/article/details/164682810 ；https://www.laladown.com/a/93.html
  - **产品含义**：GIF 只作聊天表情式备选，默认压到 **≤2 MB、长边 ≤480 px、10–15 fps、≤3 秒循环**（工程保守值，非官方上限）；朋友圈场景不要推 GIF，推 MP4/实况。GIF 无声音、256 色，照片类动态画质明显弱于 MP4，文案须说明。
- 【未验证】GIF 在微信聊天是否会被转成视频、帧数上限多少，未找到可靠来源，不作承诺。

---

## 4. 小红书 Live 图发布路径（简述）

- 【社区实测】小红书早有大量实况图笔记，iPhone 及 OPPO、vivo、荣耀等部分安卓机型可发 Live 图；发布路径是先把实况存入系统相册，再在小红书发文时从相册选图、确认编辑页实况图标亮起，避免站内大幅裁切/滤镜破坏配对。时长参考阈值约 5 秒（社区说法 3–5 秒），超了可能变静态封面；无官方永久规格。安卓能否发取决于品牌与小红书共同适配，未适配机型可能只能看不能发。抓取日期 2026-12-28，来源：https://beavery.savetimefor.fun/zh-TW/blog/send-live-photos-on-wechat-and-social-media ；https://rm.aiabus.com/post/949.html ；https://android.ithome.com/archiver/796/951.htm ；https://m.chinaz.com/2024/0920/1643576.shtml
- 产品含义：给小红书的输出与微信实况共用 ≤3 秒版本最稳；文案写「存相册后从小红书相册选图发布」，不要承诺所有安卓机型可发。

---

## 5. ffmpeg.wasm / 服务端 ffmpeg 能力边界

### 5.1 Live Photo MOV 元数据：ffmpeg 能写吗

- 【官方/规范证实】Apple 官方只公开 PhotoKit 层面的 Live Photo 资源模型（一个 Live Photo 资产含静态图+视频两份资源），未公开文件级配对元数据规格。抓取日期 2026-12-28，来源：https://developer.apple.com/documentation/photos/phassetresource ；https://developer.apple.com/design/human-interface-guidelines/live-photos
- 【社区实测】文件级配对靠同一 UUID：静态图在 EXIF APP1 → Apple MakerNote（tag `0x927C`）内 tag `0x0011`（ContentIdentifier/AssetIdentifier）；MOV 在 `moov/meta` 的 `keys`/`ilst` 里 `com.apple.quicktime.content.identifier`，常伴 `com.apple.quicktime.live-photo.auto`、`com.apple.quicktime.full-frame-rate-playback-intent`。抓取日期 2026-12-28，来源：https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md ；https://getlivephoto.com/blog/live-photo-file-format-content-identifier
- 【社区实测】**标准 ffmpeg 命令写不出可配对的 Live Photo**：`ffmpeg -movflags use_metadata_tags -metadata com.apple.quicktime.content.identifier=...` 写到的是 `moov/udta/meta`，AVFoundation/iOS 不从那里读配对信息，ExifTool 看着像对、导入仍失败。多个项目因此改为：ffmpeg 只做转码/抽帧，再用自写代码（TypeScript/Python 字节级 patch）或 ExifTool（`-api QuickTime -Keys:ContentIdentifier=`）补元数据。抓取日期 2026-12-28，来源：https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md ；http://dev.to/poirot1226/how-i-built-a-browser-local-mp4-to-iphone-live-photo-converter-ffmpegwasm-exif-tag-17-mebx-4h7b ；https://github.com/torolex/live-photo/commit/66143f73720ac9a702f676462ebcd109b25b2fc2
- 【未验证】`still-image-time` 定时元数据轨（`mebx`，`com.apple.quicktime.still-image-time`，标记封面帧时刻）是否必需，**社区结论冲突**：一派称无此轨 iOS 拒绝配对、必须手写 mebx 轨；另一派用真机原文件验证称原文件无此轨、只有音视频两轨，加了反而要删。可能与导入路径（PhotoKit `PHAssetCreationRequest` vs 存相册 vs 第三方同步工具）有关。抓取日期 2026-12-28，来源：http://dev.to/poirot1226/how-i-built-a-browser-local-mp4-to-iphone-live-photo-converter-ffmpegwasm-exif-tag-17-mebx-4h7b ；https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md
  - **产品含义**：必须自写 MP4 box patch（重建 `moov/meta` 并修正 `stco`/`co64` 绝对偏移，否则 ffprobe 正常但播放/导入损坏）；mebx 轨做成可开关，用真机矩阵（iOS 版本 × 导入方式）定默认，不要照抄任一派结论。抓取日期 2026-12-28，来源：https://getlivephoto.com/blog/live-photo-file-format-content-identifier
- 【社区实测】视频流本身也要规范化：旋转烘焙正向、≤30 fps、BT.709、SAR 1:1，否则可能静默配对失败。抓取日期 2026-12-28，来源：http://dev.to/poirot1226/how-i-built-a-browser-local-mp4-to-iphone-live-photo-converter-ffmpegwasm-exif-tag-17-mebx-4h7b

### 5.2 HEIC 解码

- 【官方/规范证实】FFmpeg 自 **7.0** 起在 changelog 列入 HEIF/AVIF still image 与 tiled still image 支持，8.1 列入 CLI tiled HEIF 支持；7.0.2 实测能解单图 HEIC，但 iPhone 大图用的 tiled grid 只写出一块 tile（1024×1024），较新 master 构建才写出完整 4032×3024；FFmpeg 无 HEIC muxer、不能写 HEIC。抓取日期 2026-12-28，来源：https://heic.fyi/learn/heic-on-linux
- 【社区实测】FFmpeg 6.1.1（Ubuntu 24.04 包）完全打不开 HEIC（`moov atom not found`）；FFmpeg 8 仍有报告称无法正确拼 tiled HEIC、把每块 tile 当独立流。结论：**服务端只靠 ffmpeg 解 HEIC 不可靠**，应配 libheif（`heif-convert`，需 libde265 等 HEVC 解码插件）或 pillow-heif/libvips，并校验输出尺寸与输入一致、防静默错图。抓取日期 2026-12-28，来源：https://heic.fyi/learn/heic-on-linux ；https://github.com/stashapp/stash/issues/6732 ；https://github.com/barrettclark/synophoto-thumbify/blob/main/README.md
- 【社区实测（推断链）】ffmpeg.wasm 现行 core 0.12.10 基于 **FFmpeg 5.1.4**，早于 HEIF still 支持的 7.0，因此**默认 ffmpeg.wasm 不能指望解 HEIC**；浏览器端 HEIC 需另配 libheif 的 WASM 构建（如 heic2any 类方案）或在 Safari 用原生解码，Chrome/Firefox 无原生 HEIC 解码。此为版本号推断，未逐一实测每个 core 构建，标社区实测而非官方。抓取日期 2026-12-28，来源：https://voyager.so/blog/mediabunny-vs-ffmpeg-wasm ；https://github.com/radiosilence/dither/issues/101
- 【社区实测】MOV 里的 HEVC 视频轨与 HEIC 静态图是两回事：ffmpeg（含 wasm 版，带 HEVC 解码器时）解 HEVC 视频轨是常规能力；难的是 HEIF 容器 + tiled grid 拼图。不要把「能转 iPhone MOV」误写成「能解 HEIC」。

### 5.3 H.264 编码性能与包体积（ffmpeg.wasm）

- 【社区实测】`@ffmpeg/core` 0.12.10 单线程 `ffmpeg-core.wasm` 未压缩约 **32.2 MB**，gzip 约 10.2 MB、Brotli 约 7.3 MB；多线程 core 体积相近（约 32.7 MB 未压缩）。须懒加载（用户点转换时再下）、长缓存，不要首屏加载。抓取日期 2026-12-28，来源：https://voyager.so/blog/mediabunny-vs-ffmpeg-wasm ；https://pixohub.com/blog/webcodecs-vs-ffmpeg-wasm ；https://git.add-ideas.de/lotobo/av-tools/raw/branch/main/docs/PERFORMANCE.md
- 【社区实测】性能量级（桌面浏览器、libx264 veryfast、1080p→720p）：10 秒片单线程约 9.2 秒、多线程（4 线程）约 2.3 秒；5 条 20 秒片单线程合计约 199 秒、多线程约 49 秒、原生 x264 约 11.5 秒。即 wasm 约比原生慢数倍、多线程约快 4 倍于单线程。抓取日期 2026-12-28，来源：https://voyager.so/blog/mediabunny-vs-ffmpeg-wasm ；https://pixohub.com/blog/webcodecs-vs-ffmpeg-wasm
  - 对本站的含义：素材只有约 3 秒，即使单线程、手机浏览器，H.264 转码也在可接受量级（秒级到十几秒，取决于分辨率与机型）；但 4K 源、慢 preset 会显著变慢，默认用 `veryfast`/`superfast` + 先降分辨率，并给进度提示。手机端具体耗时【未验证】，须真机测。
- 【社区实测】wasm 无硬件编码（无 NVENC/QuickSync/VideoToolbox），纯 CPU 软件编码；文件在内存文件系统处理，WASM 内存上限约 2 GB，移动端实际更低，大文件有 OOM 风险。3 秒短片风险低，但要限制输入大小/时长并做失败兜底。抓取日期 2026-12-28，来源：https://bytefork.tools/blog/ffmpeg-wasm-browser-video-2026/ ；https://reelsdk.com/vs/ffmpeg-wasm

### 5.4 多线程、SharedArrayBuffer 与 COOP/COEP

- 【官方/规范证实】多线程版 `@ffmpeg/core-mt` 依赖 `SharedArrayBuffer`，浏览器只对跨源隔离页面开放，须响应头 `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`（或 `credentialless` 变体）。抓取日期 2026-12-28，来源：https://ffmpeg-cookbook.com/en/articles/ffmpeg-sharedarraybuffer-error/ ；https://bytefork.tools/blog/ffmpeg-wasm-browser-video-2026/
- 【社区实测】COEP 会挡未带 `Cross-Origin-Resource-Policy` 的跨源子资源，典型受害者是广告 iframe、OAuth 弹窗、支付 iframe、跨源图片/字体；可把 COOP/COEP 只加在转换页路由、用 `credentialless`、或用 coi-serviceworker 注入。Cloudflare Pages 可用 `_headers` 按路径加头。抓取日期 2026-12-28，来源：https://pixohub.com/blog/webcodecs-vs-ffmpeg-wasm ；https://bytefork.tools/blog/ffmpeg-wasm-browser-video-2026/ ；https://ffmpeg-cookbook.com/en/articles/ffmpeg-sharedarraybuffer-error/
- 【社区实测】**单线程版 `@ffmpeg/core` 不需要 SharedArrayBuffer、不需要 COOP/COEP**，可直接用；代价是编码慢约 4 倍（见 §5.3）。对 3 秒短片，单线程版可用性成立，且避开广告/统计/第三方嵌入冲突。抓取日期 2026-12-28，来源：https://ffmpeg-cookbook.com/en/articles/ffmpeg-sharedarraybuffer-error/
  - **建议**：V1 先单线程版上线（无头要求、兼容面最大）；若真机耗时不可接受，再把转换页单独做跨源隔离切多线程，或评估 WebCodecs 硬件编码（兼容面与 HEVC 解码另议）。

### 5.5 服务端 ffmpeg

- 【社区实测】服务端原生 ffmpeg 转码快数倍、可配 libheif/ExifTool 补齐 HEIC 与元数据短板；但 MOV 配对元数据问题与 wasm 版相同——ffmpeg 本身写错位置，仍须 box patch 或 ExifTool。抓取日期 2026-12-28，来源：https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md ；https://github.com/torolex/live-photo/commit/66143f73720ac9a702f676462ebcd109b25b2fc2
- 【未验证】服务端方案的隐私/成本/合规（用户照片上传）不在本调研范围；若走服务端，须另行评估，且文案不能再宣称「本地处理不上传」。

---

## 6. 结论：微信可看输出应该提供什么

### 6.1 推荐输出组合（按可靠性排序）

| 输出 | 场景 | 可靠性 | 说明 |
|---|---|---|---|
| **MP4（H.264/AAC，约 3 秒）** | 微信聊天、朋友圈；安卓/iOS 通吃 | 最高【社区实测】 | 参数见 §3.3；这是「发微信能看」的兜底承诺，只能承诺到「标准 MP4 可在微信播放」，不能承诺不被压缩 |
| **Live Photo（JPG/HEIC+MOV 配对，≤3 秒）** | iOS 存相册后发微信聊天/朋友圈、小红书 | 中【社区实测+未验证】 | 须手动开实况开关；本站生成文件能否被微信识别须真机验证（§6.3） |
| **安卓动态照片（.MP.jpg 等）** | 安卓存相册后发微信/小红书 | 中低【未验证】 | 品牌格式不互通，逐品牌验证前不承诺 |
| **GIF（≤2 MB、长边 ≤480、10–15 fps）** | 仅微信聊天表情式发送 | 中【社区实测】 | 朋友圈必变静态，不要推朋友圈；无声音、画质弱 |

### 6.2 必须写清的用户路径说明（文案要点）

1. Live Photo：下载 → **存入系统相册** → 微信聊天「+」→照片 / 朋友圈从相册选择 → **进大图预览手动打开「实况」开关**（默认关，不开就是静态图）→ 发送。接收方点开大图、点左下角「实况」查看。版本提示：iOS 朋友圈需微信 8.0.51+、聊天需 8.0.61+；安卓朋友圈 2025-04 起分机型推送、聊天 8.0.63 内测起分品牌灰度，以实际微信为准。
2. MP4：存相册后聊天/朋友圈直接发；想保画质且文件大时走「文件」发送（约 1 GB 上限、对方下载观看）。
3. GIF：只发聊天，不发朋友圈。
4. 所有实况类文案加一句：对方机型/微信版本不支持或未灰度时，可能只看到静态图，此时请改发 MP4。

### 6.3 必须标注「需真机验证」清单（验证前不得宣传）

- [ ] 本站生成的 Live Photo（JPG+MOV、HEIC+MOV 两种）在 iOS 相册是否识别为实况；`mebx` still-image-time 轨加/不加哪种导入成功（分 iOS 版本、存相册方式测）。
- [ ] 上述 Live Photo 在微信 iOS 聊天（8.0.61+）与朋友圈（8.0.51+）打开实况开关后，接收方（iOS/安卓各一台）是否真动、是否有声音、能否存回相册。
- [ ] 实况时长边界：3.0 / 3.9 / 4.9 / 6 秒四档在微信朋友圈、聊天、小红书分别是否变静态。
- [ ] 本站生成的安卓动态照片在小米/OPPO/vivo/荣耀/三星/Pixel 相册与微信聊天/朋友圈的识别情况（逐品牌，不合并结论）。
- [ ] MP4 参数矩阵：H.264 Main vs High、带静音轨 vs 无音频轨、HEVC 源转码后，在微信 iOS/安卓聊天与朋友圈的播放与压缩表现。
- [ ] GIF 边界：2 MB / 5 MB / 10 MB、480 / 720 长边在微信聊天的发送成功率与是否变静态。
- [ ] ffmpeg.wasm 单线程版在中低端安卓机与 iPhone Safari 上转 3 秒 1080p/4K 源的耗时与 OOM 情况；HEIC 输入在各浏览器的解码路径。
- [ ] 以「文件」方式发 Live Photo 配对文件、发 MP4 的接收方实际体验（确认文案不误导）。

### 6.4 一句话结论

微信侧「能看」的最稳答案是 **≤3 秒 H.264/AAC MP4**；实况照片在微信聊天与朋友圈都已真实上线（iOS 先行、安卓分品牌灰度），但**开关默认关、时长阈值未官方公布、第三方生成文件的识别未经证实**，本站只能把 Live Photo/安卓动态照片做成「存相册+手动开实况」的进阶选项并逐项真机验证，不能承诺「发出去必动」。技术侧 ffmpeg（wasm 与服务端皆然）只负责转码抽帧，**配对元数据必须自写 box patch、HEIC 必须另配 libheif 类解码**，单线程 ffmpeg.wasm 无 COOP/COEP 要求、足以处理 3 秒短片，多线程是优化项而非必需项。

---

## 参考来源索引（抓取日期均为 2026-12-28）

- 微信 iOS 朋友圈实况官宣：https://www.cnbeta.com.tw/articles/tech/1446360.htm ；https://android.ithome.com/archiver/796/951.htm ；https://m.chinaz.com/2024/0920/1643576.shtml
- 微信聊天实况（iOS 8.0.61 / 安卓 8.0.63 内测）：https://www.ithome.com/0/879/766.htm
- 安卓朋友圈实况官宣：https://www.chinaz.com/feed/0424/1682367.shtml
- OPPO ColorOS 聊天收发实况：https://www.sydneytoday.com/content-50005041770
- 安卓微信 8.0.66 灰度：https://club.honor.com/cn/thread-29876530-1-1.html
- 实况时间线综述：https://news.znds.com/article/70074.html
- 实况时长阈值（社区）：https://rm.aiabus.com/post/949.html ；https://ip.net.coffee/ai/news/20261211x.html ；https://beavery.savetimefor.fun/zh-TW/blog/send-live-photos-on-wechat-and-social-media
- 微信视频 25 MB / 文件 1 GB：https://jpgtomp4.com/zh-cn/blog/compress-video-to-25mb-guide/ ；https://so.ijianji.com/pages/?id=702 ；https://developer.cloud.tencent.cn/article/2789817
- 朋友圈视频时长（冲突来源）：https://www.qijiku.com/weixin-pengyouquan-changshipin/ ；https://toolisland.top/en/video-tools/guide/wechat-video-format ；https://www.ckwie.com/10742.html ；https://allplatforms.io/wechat/
- GIF 朋友圈变静态 / 聊天限制：https://www.cnblogs.com/tu-pian-chu/p/22498278 ；https://www.laladown.com/a/93.html ；https://blog.csdn.net/weixin_30898555/article/details/164682810
- Apple Live Photo 官方文档：https://developer.apple.com/documentation/photos/phassetresource ；https://developer.apple.com/design/human-interface-guidelines/live-photos
- Live Photo 文件格式与 ffmpeg 元数据坑：https://github.com/reviventura/livephototools/blob/HEAD/docs/FORMATS.md ；https://getlivephoto.com/blog/live-photo-file-format-content-identifier ；http://dev.to/poirot1226/how-i-built-a-browser-local-mp4-to-iphone-live-photo-converter-ffmpegwasm-exif-tag-17-mebx-4h7b ；https://github.com/torolex/live-photo/commit/66143f73720ac9a702f676462ebcd109b25b2fc2
- HEIC / FFmpeg 版本边界：https://heic.fyi/learn/heic-on-linux ；https://github.com/stashapp/stash/issues/6732
- ffmpeg.wasm 体积与性能：https://voyager.so/blog/mediabunny-vs-ffmpeg-wasm ；https://pixohub.com/blog/webcodecs-vs-ffmpeg-wasm ；https://reelsdk.com/vs/ffmpeg-wasm
- COOP/COEP 与单线程版：https://ffmpeg-cookbook.com/en/articles/ffmpeg-sharedarraybuffer-error/ ；https://bytefork.tools/blog/ffmpeg-wasm-browser-video-2026/
