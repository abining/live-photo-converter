// Pure decision logic: can the source video bytes be handed out as-is
// (no ffmpeg.wasm transcode), or must it be transcoded to H.264 MP4?
// Kept dependency-free so Node tests can import it directly.
//
// WeChat direct-out is deliberately conservative. docs/research.md §3
// only supports "H.264 + AAC, 25–30 fps is the common recommendation"
// (community-tested, no official WeChat spec, no evidence that 60 fps
// plays reliably), so direct-out requires a *known* fps ≤ 30.5
// (30.5 tolerates 30000/1001-style rates). Unknown fps => transcode.
// HEVC (hvc1, typical iPhone Live Photo MOV) always transcodes.
export function decideDirectMp4({ forWechat = false, isWebm = false, needsTrim = false, info = {} } = {}) {
  if (isWebm) return { direct: false, reason: 'WebM 需转码为 MP4' };
  if (needsTrim) return { direct: false, reason: '已裁剪片段，需转码' };
  if (info.videoCodec !== 'avc1') {
    return { direct: false, reason: `视频编码 ${info.videoCodec || '未知'} 非 H.264，需转码` };
  }
  if (!forWechat) return { direct: true, reason: '源视频已是 H.264 且未裁剪，原样直出' };
  if (!info.width || info.width > 1280) {
    return { direct: false, reason: `视频宽 ${info.width || '未知'} 超过微信建议的 1280，需转码缩小` };
  }
  if (info.fps == null || !(info.fps > 0) || info.fps > 30.5) {
    return { direct: false, reason: `帧率 ${info.fps == null ? '未知' : info.fps.toFixed(1) + 'fps'} 超出微信保守兼容范围（≤30fps），需转码` };
  }
  if (info.audioCodec && info.audioCodec !== 'mp4a') {
    return { direct: false, reason: `音频编码 ${info.audioCodec} 非 AAC，需转码` };
  }
  return { direct: true, reason: '源视频已满足微信兼容条件（H.264、≤1280 宽、≤30fps），免转码直出' };
}
