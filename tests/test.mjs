// Round-trip tests with synthetic samples. Requires ffmpeg/ffprobe on PATH.
// Run: node tests/test.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';
import {
  buildMotionPhoto, extractMotionPhoto, parseMotionPhoto, buildLiveStill,
  readJpegAssetId, uuidv4, isJpeg,
} from '../public/lib/format.js';
import { buildLiveMovie, readContentIdentifier, movieInfo, parseBoxes, findBox } from '../public/lib/mov.js';
import { zipStore, unzip, isZip } from '../public/lib/zip.js';
import { decideDirectMp4 } from '../public/lib/compat.js';

const dir = mkdtempSync(join(tmpdir(), 'live-photo-test-'));
const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();

// Synthetic 3s H.264 MP4 + cover JPEG (testsrc, no external assets)
run('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=30:duration=3',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
  '-movflags', '+faststart', join(dir, 'video.mp4')]);
run('ffmpeg', ['-y', '-ss', '1.5', '-i', join(dir, 'video.mp4'), '-frames:v', '1', '-q:v', '2', join(dir, 'cover.jpg')]);
const mp4 = new Uint8Array(readFileSync(join(dir, 'video.mp4')));
const jpg = new Uint8Array(readFileSync(join(dir, 'cover.jpg')));
assert(isJpeg(jpg));
console.log('sample mp4', mp4.length, 'jpg', jpg.length, 'codec', movieInfo(mp4).videoCodec);

function probeDecodable(bytes, name) {
  const p = join(dir, name);
  writeFileSync(p, bytes);
  const out = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,width,height', '-show_entries', 'format=duration',
    '-of', 'csv', p]);
  // also decode first frames fully
  run('ffmpeg', ['-v', 'error', '-i', p, '-frames:v', '10', '-f', 'null', '-']);
  return out.trim().replace(/\n/g, ' ');
}

// 1. Video -> Android Motion Photo V2, then extract back
const motion = buildMotionPhoto(jpg, mp4, 1.5);
writeFileSync(join(dir, 'out.MP.jpg'), motion);
const parsed = parseMotionPhoto(motion);
assert.equal(parsed.isMotion, true);
assert.equal(parsed.flavor, 'container');
assert.equal(parsed.presentationTimestampUs, 1500000);
const extracted = extractMotionPhoto(motion);
assert.deepEqual(extracted.video, mp4, 'embedded mp4 must round-trip byte-identical');
assert(isJpeg(extracted.still));
console.log('1. video->MotionPhotoV2->extract OK, video bytes identical,', probeDecodable(extracted.video, 'extracted.mp4'));

// 2. Legacy MicroVideo flavor parsing
{
  const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" GCamera:MicroVideo="1" GCamera:MicroVideoVersion="1" GCamera:MicroVideoOffset="${mp4.length}" GCamera:MicroVideoPresentationTimestampUs="1500000"/></rdf:RDF></x:xmpmeta>`;
  const header = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0');
  const payload = new Uint8Array(header.length + xmp.length);
  payload.set(header); payload.set(new TextEncoder().encode(xmp), header.length);
  const segLen = payload.length + 2;
  const seg = new Uint8Array(2 + segLen);
  seg.set([0xff, 0xe1, segLen >> 8, segLen & 0xff]); seg.set(payload, 4);
  const legacy = new Uint8Array(2 + seg.length + (jpg.length - 2) + mp4.length);
  legacy.set(jpg.subarray(0, 2)); legacy.set(seg, 2); legacy.set(jpg.subarray(2), 2 + seg.length);
  legacy.set(mp4, 2 + seg.length + jpg.length - 2);
  const info = parseMotionPhoto(legacy);
  assert.equal(info.flavor, 'microvideo');
  assert.deepEqual(extractMotionPhoto(legacy).video, mp4);
  console.log('2. legacy MicroVideo parse/extract OK');
}

// 3. Appended-MP4 flavor (Samsung-like: no XMP, MP4 after EOI + trailer junk)
{
  const trailer = new TextEncoder().encode('MotionPhoto_Data');
  const samsungLike = new Uint8Array(jpg.length + mp4.length + trailer.length);
  samsungLike.set(jpg); samsungLike.set(mp4, jpg.length); samsungLike.set(trailer, jpg.length + mp4.length);
  const info = parseMotionPhoto(samsungLike);
  assert.equal(info.isMotion, true);
  assert.deepEqual(extractMotionPhoto(samsungLike).video, mp4, 'trailer must be trimmed');
  console.log('3. appended-MP4 (Samsung-like) parse/extract + trailer trim OK');
}

// 4. Video -> iPhone Live Photo pair (.pvt.zip), UUID pairing
const uuid = uuidv4();
const liveStill = buildLiveStill(jpg, uuid);
const liveMovie = buildLiveMovie(mp4, uuid, 1.5);
assert.equal(readJpegAssetId(liveStill), uuid, 'JPEG MakerNote AssetIdentifier');
assert.equal(readContentIdentifier(liveMovie), uuid, 'MOV content identifier');
assert(findBox(liveMovie, ['moov', 'meta']), 'moov/meta present (QuickTime style)');
assert(!findBox(liveMovie, ['moov', 'udta']), 'no moov/udta (ffmpeg-style meta would not pair)');
assert.equal(new TextDecoder().decode(liveMovie.subarray(8, 12)), 'qt  ', 'ftyp brand qt');
assert(new TextDecoder().decode(liveMovie).includes('still-image-time'), 'mebx still-image-time track');
assert(new TextDecoder().decode(motion).includes('GCamera:MicroVideoOffset'), 'legacy MicroVideo fields written');
assert(new TextDecoder().decode(motion).includes('Item:Semantic="Primary" Item:Length="0"'), 'Primary Length 0 per spec');
const topTypes = parseBoxes(liveMovie).map(b => b.type);
console.log('4. Live Photo pair UUID match OK, mov boxes:', topTypes.join(','),
  '| decodable:', probeDecodable(liveMovie, 'live.mov'));
const pvt = zipStore([
  { name: 'IMG_0001.JPG', data: liveStill },
  { name: 'IMG_0001.MOV', data: liveMovie },
]);
assert(isZip(pvt));
const unzipped = await unzip(pvt);
assert.equal(unzipped.length, 2);
assert.deepEqual(unzipped[0].data, liveStill);
assert.deepEqual(unzipped[1].data, liveMovie);
console.log('   .pvt.zip write/read round-trip OK');

// 5. Android Motion -> iPhone Live (via extract + rebuild), and back
{
  const ex = extractMotionPhoto(motion);
  const u2 = uuidv4();
  const still2 = buildLiveStill(ex.still, u2);
  const movie2 = buildLiveMovie(ex.video, u2, 1.5);
  assert.equal(readJpegAssetId(still2), readContentIdentifier(movie2));
  console.log('5. Motion->Live OK |', probeDecodable(movie2, 'motion2live.mov'));
  // Live -> Motion
  const motion2 = buildMotionPhoto(still2, ex.video, 1.5);
  assert.deepEqual(extractMotionPhoto(motion2).video, mp4);
  console.log('   Live->Motion OK');
}

// 6. Non-faststart MP4 (moov at end) -> Live movie still decodable
run('ffmpeg', ['-y', '-i', join(dir, 'video.mp4'), '-c', 'copy', join(dir, 'plain.mp4')]);
{
  const plain = new Uint8Array(readFileSync(join(dir, 'plain.mp4')));
  const types = parseBoxes(plain).map(b => b.type);
  const live = buildLiveMovie(plain, uuidv4(), 0.5);
  console.log('6. moov-at-end input boxes:', types.join(','), '| live decodable:', probeDecodable(live, 'plain-live.mov'));
}

// 7. WeChat direct-out decision (no ffmpeg when source already compatible)
{
  const info = movieInfo(mp4);
  assert.equal(info.videoCodec, 'avc1');
  assert.equal(info.audioCodec, 'mp4a', 'audio codec parsed');
  assert(Math.abs(info.fps - 30) < 0.5, `fps parsed from mdhd/stsz, got ${info.fps}`);
  const base = { forWechat: true, isWebm: false, needsTrim: false, info };
  assert.equal(decideDirectMp4(base).direct, true, 'avc1 640x480 30fps untrimmed -> direct');
  assert.equal(decideDirectMp4({ ...base, info: { ...info, videoCodec: 'hvc1' } }).direct, false, 'HEVC must transcode');
  assert.equal(decideDirectMp4({ ...base, info: { ...info, width: 1920 } }).direct, false, 'oversized must transcode');
  assert.equal(decideDirectMp4({ ...base, needsTrim: true }).direct, false, 'trimmed must transcode');
  assert.equal(decideDirectMp4({ ...base, isWebm: true }).direct, false, 'WebM must transcode');
  assert.equal(decideDirectMp4({ ...base, info: { ...info, fps: 60 } }).direct, false, '60fps conservative transcode');
  assert.equal(decideDirectMp4({ ...base, info: { ...info, fps: null } }).direct, false, 'unknown fps conservative transcode');
  assert.equal(decideDirectMp4({ ...base, info: { ...info, audioCodec: 'samr' } }).direct, false, 'non-AAC audio must transcode');
  // Non-WeChat outputs keep the old avc1 direct-out (any width/fps)
  assert.equal(decideDirectMp4({ forWechat: false, info: { videoCodec: 'avc1', width: 3840, fps: 60 } }).direct, true);
  assert.equal(decideDirectMp4({ forWechat: false, needsTrim: true, info }).direct, false);
  console.log('7. WeChat direct-out decision OK, synthetic fps =', info.fps.toFixed(2), 'audio =', info.audioCodec);
}

console.log('\nALL TESTS PASSED. Artifacts in', dir);
