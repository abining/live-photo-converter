import {
  isJpeg, parseMotionPhoto, extractMotionPhoto, buildMotionPhoto,
  buildLiveStill, readJpegAssetId, uuidv4,
} from './lib/format.js?v=20261228-2';
import { buildLiveMovie, readContentIdentifier, movieInfo } from './lib/mov.js?v=20261228-2';
import { zipStore, unzip, isZip } from './lib/zip.js?v=20261228-2';
import { decideDirectMp4 } from './lib/compat.js?v=20261228-2';

const $ = id => document.getElementById(id);
const state = {
  kind: null,        // 'motion' | 'live' | 'video'
  still: null,       // Uint8Array JPEG (may be null for pure video)
  stillIsHeic: false,
  video: null,       // Uint8Array MP4/MOV/WebM
  videoName: 'video.mp4',
  duration: 0,
  coverHint: null,   // seconds
  baseName: 'livebridge',
};
let previewUrls = [];

function setStatus(msg, cls = '') {
  const el = $('status');
  el.textContent = msg;
  el.className = 'status ' + cls;
}
function fmtSize(n) {
  return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB';
}
function extOf(name) { return (name.split('.').pop() || '').toLowerCase(); }
function baseOf(name) { return name.replace(/\.[^.]+$/, '') || 'livebridge'; }

// ---------- input classification ----------
async function classify(files) {
  const items = [];
  for (const f of files) {
    const data = new Uint8Array(await f.arrayBuffer());
    if (isZip(data) || ['pvt', 'zip'].includes(extOf(f.name))) {
      for (const inner of await unzip(data)) {
        items.push({ name: inner.name.split('/').pop(), data: inner.data });
      }
    } else items.push({ name: f.name, data });
  }
  let still = null, stillHeic = false, video = null, videoName = '', kind = null, coverHint = null, base = 'livebridge';
  for (const it of items) {
    const ext = extOf(it.name);
    if (isJpeg(it.data)) {
      const info = parseMotionPhoto(it.data);
      if (info.isMotion) {
        const ex = extractMotionPhoto(it.data);
        still = ex.still; video = ex.video; videoName = baseOf(it.name) + '.mp4';
        kind = 'motion'; base = baseOf(it.name);
        if (info.presentationTimestampUs != null) coverHint = info.presentationTimestampUs / 1e6;
        continue;
      }
      still = it.data; base = baseOf(it.name);
    } else if (['heic', 'heif'].includes(ext)) {
      still = it.data; stillHeic = true; base = baseOf(it.name);
    } else if (['mov', 'mp4', 'm4v', 'webm'].includes(ext) || new TextDecoder().decode(it.data.subarray(4, 8)) === 'ftyp') {
      video = it.data; videoName = it.name; if (!still) base = baseOf(it.name);
    } else if (ext === 'png') {
      still = await pngToJpeg(it.data); base = baseOf(it.name);
    }
  }
  if (!video) throw new Error('没找到视频部分：动态照片需要内嵌视频，实况照片需要照片+MOV 配对，普通转换请给视频文件。');
  if (!kind) kind = still ? 'live' : 'video';
  Object.assign(state, { kind, still, stillIsHeic: stillHeic, video, videoName, coverHint, baseName: base });
  return state;
}

async function pngToJpeg(data) {
  const bmp = await createImageBitmap(new Blob([data], { type: 'image/png' }));
  const canvas = Object.assign(document.createElement('canvas'), { width: bmp.width, height: bmp.height });
  canvas.getContext('2d').drawImage(bmp, 0, 0);
  const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.92));
  return new Uint8Array(await blob.arrayBuffer());
}

// ---------- preview ----------
function blobUrl(data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  previewUrls.push(url);
  return url;
}
async function setupPreview() {
  previewUrls.forEach(u => URL.revokeObjectURL(u)); previewUrls = [];
  const video = $('previewVideo'), img = $('previewImg');
  video.src = blobUrl(state.video, state.videoName.endsWith('.webm') ? 'video/webm' : 'video/mp4');
  await new Promise((resolve, reject) => {
    video.onloadedmetadata = resolve;
    video.onerror = () => reject(new Error('浏览器无法预览这个视频（可能是 HEVC 编码），转换时会自动转码，预览封面可能缺失。'));
    setTimeout(resolve, 4000);
  }).catch(e => setStatus(e.message, 'error'));
  state.duration = isFinite(video.duration) ? video.duration : (movieInfo(state.video).durationSec || 3);
  const dur = state.duration;
  $('startRange').max = Math.max(0, dur - 0.5).toFixed(1);
  $('startRange').value = 0;
  $('durRange').value = Math.min(3, dur).toFixed(1);
  const cover = state.coverHint != null && state.coverHint < dur ? state.coverHint : Math.min(1.5, dur / 2);
  $('coverRange').max = $('durRange').value;
  $('coverRange').value = Math.min(cover, Number($('durRange').value)).toFixed(1);
  syncLabels();
  if (state.still && !state.stillIsHeic) img.src = blobUrl(state.still, 'image/jpeg');
  else await showFrameAt(cover).catch(() => { img.removeAttribute('src'); });
  const kindText = { motion: '安卓动态照片', live: '实况照片配对 / 照片+视频', video: '普通视频' }[state.kind];
  const info = movieInfo(state.video);
  $('sourceInfo').textContent =
    `识别为：${kindText} · 视频 ${dur.toFixed(1)} 秒${info.videoCodec ? ' · 编码 ' + info.videoCodec : ''}` +
    `${info.width ? ` · ${info.width}×${info.height}` : ''}${info.fps ? ` · ${info.fps.toFixed(0)}fps` : ''} · ${fmtSize(state.video.length)}` +
    (state.stillIsHeic ? ' · 静图为 HEIC' : '');
  $('work').hidden = false;
  setStatus('已载入。调整片段与封面后，选择导出格式。', 'ok');
}
function syncLabels() {
  $('startVal').textContent = Number($('startRange').value).toFixed(1) + ' 秒';
  $('durVal').textContent = Number($('durRange').value).toFixed(1) + ' 秒';
  $('coverVal').textContent = '片段内 ' + Number($('coverRange').value).toFixed(1) + ' 秒';
  $('coverRange').max = $('durRange').value;
  if (Number($('coverRange').value) > Number($('durRange').value)) $('coverRange').value = $('durRange').value;
}
function trimParams() {
  return {
    start: Number($('startRange').value),
    dur: Math.min(Number($('durRange').value), Math.max(0.5, state.duration - Number($('startRange').value))),
    cover: Number($('coverRange').value),
  };
}
async function showFrameAt(t) {
  const video = $('previewVideo');
  if (!video.duration) return;
  await new Promise(resolve => {
    const onSeek = () => { video.removeEventListener('seeked', onSeek); resolve(); };
    video.addEventListener('seeked', onSeek);
    video.currentTime = Math.min(t, video.duration - 0.05);
    setTimeout(resolve, 1500);
  });
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth || 640; canvas.height = video.videoHeight || 480;
  canvas.getContext('2d').drawImage(video, 0, 0);
  $('previewImg').src = canvas.toDataURL('image/jpeg', 0.85);
}

// hold-to-play preview
{
  const preview = $('preview'), video = $('previewVideo');
  const play = () => {
    const { start, dur } = trimParams();
    video.currentTime = start;
    video.play().catch(() => {});
    preview.classList.add('playing');
    video.ontimeupdate = () => { if (video.currentTime > start + dur) video.currentTime = start; };
  };
  const stop = () => { video.pause(); preview.classList.remove('playing'); };
  preview.addEventListener('pointerdown', e => { e.preventDefault(); play(); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => preview.addEventListener(ev, stop));
  preview.addEventListener('mouseenter', () => { if (matchMedia('(hover:hover)').matches) play(); });
  preview.addEventListener('mouseleave', stop);
}
['startRange', 'durRange'].forEach(id => $(id).addEventListener('input', syncLabels));
$('coverRange').addEventListener('input', () => {
  syncLabels();
  const { start, cover } = trimParams();
  showFrameAt(start + cover).catch(() => {});
});

// ---------- ffmpeg.wasm (lazy, multi-CDN fallback) ----------
// unpkg alone proved unreliable (incl. for users in China), so try a
// China npm mirror first, then jsDelivr, then unpkg. Each attempt gets
// a hard 45s budget; on timeout/failure we move to the next CDN instead
// of spinning forever, and total failure surfaces a clear error (the
// click handler's finally re-enables the buttons).
const FFMPEG_CDNS = [
  { name: 'npmmirror 国内镜像',
    ffmpeg: 'https://registry.npmmirror.com/@ffmpeg/ffmpeg/0.12.15/files/dist/esm',
    core: 'https://registry.npmmirror.com/@ffmpeg/core/0.12.6/files/dist/esm' },
  { name: 'jsDelivr',
    ffmpeg: 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.15/dist/esm',
    core: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm' },
  { name: 'unpkg',
    ffmpeg: 'https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/esm',
    core: 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm' },
];
const FFMPEG_LOAD_TIMEOUT_MS = 45000;

async function fetchBlobURL(url, type, signal, onProgress) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || !onProgress) {
    return URL.createObjectURL(new Blob([await res.arrayBuffer()], { type }));
  }
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0, lastPct = -1;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); received += value.length;
    if (total) {
      const pct = Math.floor(received / total * 100);
      if (pct !== lastPct) { lastPct = pct; onProgress(pct); }
    }
  }
  return URL.createObjectURL(new Blob(chunks, { type }));
}

async function loadFfmpegFrom(cdn, attemptLabel) {
  const ctrl = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new Error(`超过 ${FFMPEG_LOAD_TIMEOUT_MS / 1000} 秒未加载完成`));
    }, FFMPEG_LOAD_TIMEOUT_MS);
  });
  const work = (async () => {
    setStatus(`正在加载本地转码组件 ffmpeg.wasm（${attemptLabel}，首次约 30MB，之后走缓存）…`);
    const { FFmpeg } = await import(`${cdn.ffmpeg}/index.js`);
    const ff = new FFmpeg();
    ff.on('progress', ({ progress }) => {
      const bar = $('progress');
      bar.hidden = false; bar.value = Math.max(0, Math.min(1, progress));
    });
    const [classWorkerURL, coreURL, wasmURL] = await Promise.all([
      fetchBlobURL(`${cdn.ffmpeg}/worker.js`, 'text/javascript', ctrl.signal),
      fetchBlobURL(`${cdn.core}/ffmpeg-core.js`, 'text/javascript', ctrl.signal),
      fetchBlobURL(`${cdn.core}/ffmpeg-core.wasm`, 'application/wasm', ctrl.signal,
        pct => setStatus(`正在加载本地转码组件 ffmpeg.wasm（${attemptLabel}，已下载 ${pct}%）…`)),
    ]);
    await ff.load({ classWorkerURL, coreURL, wasmURL });
    return ff;
  })();
  try { return await Promise.race([work, timeout]); }
  finally { clearTimeout(timer); }
}

let ffmpegPromise = null;
async function getFfmpeg() {
  if (!ffmpegPromise) {
    ffmpegPromise = (async () => {
      const failures = [];
      for (let i = 0; i < FFMPEG_CDNS.length; i++) {
        const cdn = FFMPEG_CDNS[i];
        try {
          return await loadFfmpegFrom(cdn, `源 ${i + 1}/${FFMPEG_CDNS.length}：${cdn.name}`);
        } catch (e) {
          failures.push(`${cdn.name}（${e.message || e}）`);
          if (i + 1 < FFMPEG_CDNS.length) {
            setStatus(`转码组件从 ${cdn.name} 加载失败，正在切换下一个源重试…`, 'error');
          }
        }
      }
      throw new Error('转码组件加载失败：已依次尝试 ' + failures.join('、') +
        '。请检查网络后重试；若源视频已是 H.264 小尺寸短视频，「微信可看视频」可免转码直出，不受影响。');
    })().catch(e => { ffmpegPromise = null; $('progress').hidden = true; throw e; });
  }
  return ffmpegPromise;
}
async function runFfmpeg(args, inputName, inputData, outputName) {
  const ff = await getFfmpeg();
  await ff.writeFile(inputName, inputData);
  const code = await ff.exec(args);
  if (code !== 0) throw new Error('ffmpeg 转码失败，文件可能损坏或编码不受支持。');
  const out = await ff.readFile(outputName);
  await ff.deleteFile(inputName).catch(() => {});
  await ff.deleteFile(outputName).catch(() => {});
  $('progress').hidden = true;
  return new Uint8Array(out);
}

// Transcode/trim to H.264 MP4. Skips ffmpeg entirely when the source
// already fits the target — including WeChat output when the source is
// already H.264, ≤1280 wide, known ≤30fps, untrimmed (see lib/compat.js;
// HEVC/WebM/oversized/trimmed sources still transcode).
async function ensureMp4({ forWechat = false } = {}) {
  const { start, dur } = trimParams();
  const info = movieInfo(state.video);
  const isWebm = state.videoName.endsWith('.webm');
  const needsTrim = start > 0.05 || dur < state.duration - 0.15;
  const decision = decideDirectMp4({ forWechat, isWebm, needsTrim, info });
  if (decision.direct) {
    if (forWechat) setStatus(decision.reason + '，无需下载转码组件。', 'ok');
    return state.video;
  }
  const inputName = 'in' + (isWebm ? '.webm' : '.mov');
  const scale = forWechat
    ? "scale='min(1280,iw)':'-2',fps=30"
    : "scale='min(1920,iw)':'-2'";
  const args = ['-ss', String(start), '-t', String(dur), '-i', inputName,
    '-vf', scale, '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-crf', forWechat ? '23' : '20', '-preset', 'veryfast',
    ...(forWechat ? ['-maxrate', '5M', '-bufsize', '10M'] : []),
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', 'out.mp4'];
  setStatus(`正在本地转码为 H.264 MP4（${decision.reason}）…`);
  return runFfmpeg(args, inputName, state.video, 'out.mp4');
}

async function ensureStillJpeg() {
  const { start, cover } = trimParams();
  // Reuse original still when cover wasn't moved away from its hint much
  // and the still is already JPEG.
  if (state.still && !state.stillIsHeic && state.kind !== 'video') {
    const hint = state.coverHint ?? cover;
    if (Math.abs(hint - cover) < 0.2 && start < 0.05) return state.still;
  }
  if (state.still && state.stillIsHeic) {
    try {
      const bmp = await createImageBitmap(new Blob([state.still], { type: 'image/heic' }));
      const canvas = Object.assign(document.createElement('canvas'), { width: bmp.width, height: bmp.height });
      canvas.getContext('2d').drawImage(bmp, 0, 0);
      const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.92));
      if (blob) return new Uint8Array(await blob.arrayBuffer());
    } catch { /* fall through to frame capture */ }
  }
  // Capture cover frame from video element
  try {
    const video = $('previewVideo');
    if (video.videoWidth) {
      await showFrameAt(start + cover);
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth; canvas.height = video.videoHeight;
      canvas.getContext('2d').drawImage(video, 0, 0);
      const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.92));
      if (blob && blob.size > 1000) return new Uint8Array(await blob.arrayBuffer());
    }
  } catch { /* fall through to ffmpeg */ }
  setStatus('正在用 ffmpeg 抽取封面帧…');
  const inputName = state.videoName.endsWith('.webm') ? 'in.webm' : 'in.mov';
  return runFfmpeg(['-ss', String(start + cover), '-i', inputName, '-frames:v', '1', '-q:v', '2', 'cover.jpg'],
    inputName, state.video, 'cover.jpg');
}

// ---------- outputs ----------
function download(data, name, type, note) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  const result = $('result');
  result.hidden = false;
  result.innerHTML = `已生成 <a href="${url}" download="${name}">${name}</a>（${fmtSize(data.length)}）。${note || ''}`;
  setStatus('转换完成。', 'ok');
}

const outputs = {
  async motion() {
    const { cover } = trimParams();
    const [still, mp4] = [await ensureStillJpeg(), await ensureMp4()];
    download(buildMotionPhoto(still, mp4, cover), `${state.baseName}.MP.jpg`, 'image/jpeg',
      '存入安卓手机相册 / Google 相册即可按动态照片查看；发微信请改用 MP4。');
  },
  async live() {
    const { cover } = trimParams();
    const [still, mp4] = [await ensureStillJpeg(), await ensureMp4()];
    const uuid = uuidv4();
    const liveStill = buildLiveStill(still, uuid);
    const liveMovie = buildLiveMovie(mp4, uuid, cover);
    if (readJpegAssetId(liveStill) !== readContentIdentifier(liveMovie)) throw new Error('配对标识写入校验失败');
    const plist = new TextEncoder().encode(
      '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>PFVideoComplementMetadataVersionKey</key><string>1</string></dict></plist>\n');
    const zip = zipStore([
      { name: `${state.baseName}.pvt/${state.baseName}.JPG`, data: liveStill },
      { name: `${state.baseName}.pvt/${state.baseName}.MOV`, data: liveMovie },
      { name: `${state.baseName}.pvt/metadata.plist`, data: plist },
    ]);
    download(zip, `${state.baseName}.pvt.zip`, 'application/zip',
      '解压后把 JPG 和 MOV 一起隔空投送 / 存入 iPhone 相册，即为实况照片；朋友圈发布需较新版微信。');
  },
  async wechat() {
    const mp4 = await ensureMp4({ forWechat: true });
    download(mp4, `${state.baseName}-wechat.mp4`, 'video/mp4',
      'H.264/AAC、≤1280 宽、≤30fps，微信聊天和朋友圈可直接发送播放。');
  },
  async gif() {
    const { start, dur } = trimParams();
    const inputName = state.videoName.endsWith('.webm') ? 'in.webm' : 'in.mov';
    setStatus('正在生成 GIF…');
    const gif = await runFfmpeg(
      ['-ss', String(start), '-t', String(dur), '-i', inputName,
       '-vf', "fps=12,scale='min(480,iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
       'out.gif'], inputName, state.video, 'out.gif');
    download(gif, `${state.baseName}.gif`, 'image/gif', '微信聊天里可自动播放；朋友圈不支持直接发 GIF。');
  },
  async still() {
    download(await ensureStillJpeg(), `${state.baseName}-cover.jpg`, 'image/jpeg');
  },
  async video() {
    download(await ensureMp4(), `${state.baseName}.mp4`, 'video/mp4');
  },
};
document.querySelectorAll('.out').forEach(btn => {
  btn.addEventListener('click', async () => {
    document.querySelectorAll('.out').forEach(b => b.disabled = true);
    $('result').hidden = true;
    try { await outputs[btn.dataset.out](); }
    catch (e) { setStatus(e.message || String(e), 'error'); }
    finally {
      document.querySelectorAll('.out').forEach(b => b.disabled = false);
      $('progress').hidden = true;
    }
  });
});

// ---------- file intake ----------
const drop = $('drop'), input = $('fileInput');
drop.addEventListener('click', () => input.click());
drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') input.click(); });
['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('drag'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('drag'); }));
drop.addEventListener('drop', e => handleFiles([...e.dataTransfer.files]));
input.addEventListener('change', () => handleFiles([...input.files]));
async function handleFiles(files) {
  if (!files.length) return;
  $('work').hidden = false;
  setStatus('正在解析文件…');
  try {
    await classify(files);
    await setupPreview();
    $('work').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    setStatus(e.message || String(e), 'error');
  }
}
