// MP4/MOV box manipulation for Apple Live Photo pairing metadata.
// Adds/replaces moov/udta/meta with com.apple.quicktime.content.identifier
// and a timed-metadata track (mebx) carrying com.apple.quicktime.still-image-time.
import { concatBytes, te, td, ascii, readU32be, u32be } from './format.js';

export function parseBoxes(b, start = 0, end = b.length) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = readU32be(b, pos);
    const type = ascii(b, pos + 4, 4);
    let header = 8;
    if (size === 1) { size = readU32be(b, pos + 8) * 2 ** 32 + readU32be(b, pos + 12); header = 16; }
    else if (size === 0) size = end - pos;
    if (size < header || pos + size > end) break;
    boxes.push({ type, start: pos, size, header, end: pos + size });
    pos += size;
  }
  return boxes;
}
export function box(type, ...payloads) {
  const body = concatBytes(payloads);
  return concatBytes([u32be(8 + body.length), te.encode(type), body]);
}
function fullBox(type, version, flags, ...payloads) {
  return box(type, new Uint8Array([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...payloads);
}

export function findBox(b, path) {
  let start = 0, end = b.length, found = null;
  for (const type of path) {
    found = parseBoxes(b, start, end).find(x => x.type === type);
    if (!found) return null;
    start = found.start + found.header + (type === 'meta' ? 4 : 0);
    end = found.end;
  }
  return found;
}
export function movieInfo(b) {
  const mvhd = findBox(b, ['moov', 'mvhd']);
  let timescale = 600, duration = 0;
  if (mvhd) {
    const v = b[mvhd.start + 8];
    const o = mvhd.start + 8 + 4;
    if (v === 1) { timescale = readU32be(b, o + 16); duration = readU32be(b, o + 20) * 2 ** 32 + readU32be(b, o + 24); }
    else { timescale = readU32be(b, o + 8); duration = readU32be(b, o + 12); }
  }
  let maxTrackId = 0, hasVideo = false, videoCodec = null, width = 0, height = 0, videoTrackId = 0;
  let fps = null, audioCodec = null;
  const moov = findBox(b, ['moov']);
  if (moov) {
    for (const trak of parseBoxes(b, moov.start + 8, moov.end).filter(x => x.type === 'trak')) {
      const tkhd = parseBoxes(b, trak.start + 8, trak.end).find(x => x.type === 'tkhd');
      let thisTrackId = 0;
      if (tkhd) {
        const v = b[tkhd.start + 8], o = tkhd.start + 12;
        const id = v === 1 ? readU32be(b, o + 16) : readU32be(b, o + 8);
        thisTrackId = id;
        maxTrackId = Math.max(maxTrackId, id);
        const w = readU32be(b, tkhd.end - 8) / 65536, h = readU32be(b, tkhd.end - 4) / 65536;
        if (w > 0) { width = w; height = h; }
      }
      const inner = b.subarray(trak.start + 8, trak.end);
      const base = trak.start + 8;
      const hdlr = findBox(inner, ['mdia', 'hdlr']);
      const handler = hdlr ? ascii(b, base + hdlr.start + 16, 4) : null;
      const stsd = findBox(inner, ['mdia', 'minf', 'stbl', 'stsd']);
      const codec = stsd && readU32be(b, base + stsd.start + 12) > 0
        ? ascii(b, base + stsd.start + 20, 4) : null;
      if (handler === 'vide') {
        hasVideo = true; videoTrackId = thisTrackId;
        videoCodec = codec;
        // fps = sample count / track duration (mdhd timescale+duration,
        // stsz sample_count). Null when any piece is missing.
        const mdhd = findBox(inner, ['mdia', 'mdhd']);
        const stsz = findBox(inner, ['mdia', 'minf', 'stbl', 'stsz']);
        if (mdhd && stsz) {
          const v = b[base + mdhd.start + 8];
          const ts = v === 1 ? readU32be(b, base + mdhd.start + 28) : readU32be(b, base + mdhd.start + 20);
          const dur = v === 1
            ? readU32be(b, base + mdhd.start + 32) * 2 ** 32 + readU32be(b, base + mdhd.start + 36)
            : readU32be(b, base + mdhd.start + 24);
          const samples = readU32be(b, base + stsz.start + 16); // header+fullbox+sample_size
          if (ts > 0 && dur > 0 && samples > 0) fps = samples / (dur / ts);
        }
      } else if (handler === 'soun') {
        audioCodec = codec;
      }
    }
  }
  return { timescale, duration, durationSec: timescale ? duration / timescale : 0,
           maxTrackId, hasVideo, videoCodec, width, height, videoTrackId, fps, audioCodec };
}

export function readContentIdentifier(b) {
  const text = td.decode(b);
  const idx = text.indexOf('com.apple.quicktime.content.identifier');
  if (idx < 0) return null;
  const m = text.slice(idx, idx + 512).match(/[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/);
  return m ? m[0].toUpperCase() : null;
}

function keysBox(keys) {
  const entries = keys.map(k => {
    const kb = te.encode(k);
    return concatBytes([u32be(8 + kb.length), te.encode('mdta'), kb]);
  });
  return fullBox('keys', 0, 0, u32be(keys.length), ...entries);
}
function metaBox(uuid) {
  // QuickTime-style meta directly under moov: plain container box with NO
  // version/flags (unlike MP4 meta full box), hdlr handler type 'mdta'.
  // Writing this under moov/udta/meta (ffmpeg use_metadata_tags style) is
  // NOT read by AVFoundation/iOS for Live Photo pairing.
  const hdlr = fullBox('hdlr', 0, 0, u32be(0), te.encode('mdta'),
    new Uint8Array(12), te.encode('\0'));
  const keys = keysBox(['com.apple.quicktime.content.identifier']);
  const data = box('data', u32be(1), u32be(0), te.encode(uuid)); // type 1 = UTF-8
  const ilst = box('ilst', box('\x00\x00\x00\x01', data));
  return box('meta', hdlr, keys, ilst);
}

// Timed metadata track for still-image-time. Sample data is appended to mdat;
// stco must point at it, so caller supplies the absolute offset.
function stillImageTimeTrak(trackId, videoTrackId, movieTimescale, coverTimeSec, sampleOffset) {
  const now = Math.floor(Date.now() / 1000) + 2082844800; // Mac epoch
  const coverTicks = Math.max(0, Math.round(coverTimeSec * movieTimescale));
  const tkhd = fullBox('tkhd', 0, 0, u32be(now), u32be(now), u32be(trackId), u32be(0),
    u32be(coverTicks + 1), new Uint8Array(8), new Uint8Array(8),
    concatBytes([u32be(0x00010000), u32be(0), u32be(0), u32be(0), u32be(0x00010000), u32be(0), u32be(0), u32be(0), u32be(0x40000000)]),
    u32be(0), u32be(0));
  // Cover moment is expressed by delaying the single sample with an empty
  // edit (media_time=-1) of coverTicks, then a 1-tick media edit.
  const elst = fullBox('elst', 0, 0, u32be(2),
    u32be(coverTicks), u32be(0xffffffff), new Uint8Array([0, 1, 0, 0]),
    u32be(1), u32be(0), new Uint8Array([0, 1, 0, 0]));
  const edts = box('edts', elst);
  const tref = box('tref', box('cdsc', u32be(videoTrackId || 1)));
  const mdhd = fullBox('mdhd', 0, 0, u32be(now), u32be(now), u32be(movieTimescale),
    u32be(1), new Uint8Array([0x55, 0xc4, 0, 0])); // language 'und'
  const hdlr = fullBox('hdlr', 0, 0, u32be(0), te.encode('meta'), new Uint8Array(12), te.encode('\0'));
  const nmhd = fullBox('nmhd', 0, 0);
  const dref = fullBox('dref', 0, 0, u32be(1), fullBox('url ', 0, 1));
  const dinf = box('dinf', dref);
  const mebx = box('mebx', new Uint8Array(6), new Uint8Array([0, 1]),
    keysBox(['com.apple.quicktime.still-image-time']));
  const stsd = fullBox('stsd', 0, 0, u32be(1), mebx);
  const stts = fullBox('stts', 0, 0, u32be(1), u32be(1), u32be(1));
  const stsc = fullBox('stsc', 0, 0, u32be(1), u32be(1), u32be(1), u32be(1));
  const sample = stillImageTimeSample();
  const stsz = fullBox('stsz', 0, 0, u32be(0), u32be(1), u32be(sample.length));
  const stco = fullBox('stco', 0, 0, u32be(1), u32be(sampleOffset));
  const stbl = box('stbl', stsd, stts, stsc, stsz, stco);
  const minf = box('minf', nmhd, dinf, stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  return { trak: box('trak', tkhd, tref, edts, mdia), sample };
}
// mebx sample: item box whose type is the 1-based key index; the
// still-image-time value itself is -1 (the moment is in the edit list).
export function stillImageTimeSample() {
  const value = new Uint8Array(8);
  new DataView(value.buffer).setBigInt64(0, -1n);
  return box('\x00\x00\x00\x01', value);
}

// Rewrite an MP4/MOV into a Live Photo movie: same UUID as the still,
// still-image-time metadata track. Video/audio sample data is untouched;
// we append a new mdat for the metadata sample and rebuild moov.
// NOTE: if moov precedes mdat (faststart), growing moov shifts mdat and
// invalidates stco/co64 offsets in existing tracks, so we relocate moov
// to the end of file and fix chunk offsets by the shift delta.
export function buildLiveMovie(input, uuid, coverTimeSec = 0) {
  const top = parseBoxes(input);
  const moov = top.find(x => x.type === 'moov');
  if (!moov) throw new Error('视频缺少 moov，无法写入实况元数据');
  const info = movieInfo(input);
  const movieDuration = info.duration || Math.round(3 * info.timescale);

  // Existing moov children minus old udta (we replace it) and old meta traks.
  const children = parseBoxes(input, moov.start + moov.header, moov.end);
  const kept = [];
  for (const c of children) {
    if (c.type === 'udta' || c.type === 'meta') continue;
    if (c.type === 'trak') {
      const hdlr = findBox(input.subarray(c.start + 8, c.end), ['mdia', 'hdlr']);
      if (hdlr && ascii(input, c.start + 8 + hdlr.start + 16, 4) === 'meta') continue;
    }
    kept.push(c);
  }
  const meta = metaBox(uuid);

  // Layout: [all non-moov boxes in original order][mdat: meta sample][moov]
  const nonMoov = top.filter(x => x.type !== 'moov');
  // QuickTime brand for Live Photo MOV
  const qtFtyp = box('ftyp', te.encode('qt  '), u32be(0), te.encode('qt  '));
  const transformed = nonMoov.map(x => x.type === 'ftyp' ? qtFtyp : input.subarray(x.start, x.end));
  const baseLen = transformed.reduce((n, x) => n + x.length, 0);
  const sampleOffset = baseLen + 8; // after new mdat header
  const { trak, sample } = stillImageTimeTrak(info.maxTrackId + 1, info.videoTrackId,
    info.timescale, coverTimeSec, sampleOffset);
  const newMoovChildren = kept.map(c => new Uint8Array(input.subarray(c.start, c.end)));
  // Fix chunk offsets: original mdat position(s) shift because moov moved.
  // Compute per-box delta: new start of each non-moov box vs old start.
  let newPos = 0;
  const deltas = nonMoov.map((x, i) => { const d = newPos - x.start; newPos += transformed[i].length; return { start: x.start, end: x.end, delta: d }; });
  const deltaFor = (offset) => {
    for (const d of deltas) if (offset >= d.start && offset < d.end) return d.delta;
    return 0;
  };
  const fixedChildren = newMoovChildren.map(child => fixChunkOffsets(child, deltaFor));
  const newMoov = box('moov', ...fixedChildren, trak, meta);
  const parts = [...transformed];
  parts.push(box('mdat', sample));
  parts.push(newMoov);
  return concatBytes(parts);
}

function fixChunkOffsets(trakOrOther, deltaFor) {
  const b = new Uint8Array(trakOrOther);
  const walk = (start, end) => {
    for (const bx of parseBoxes(b, start, end)) {
      if (bx.type === 'stco') {
        const count = readU32be(b, bx.start + 12);
        for (let i = 0; i < count; i++) {
          const o = bx.start + 16 + i * 4;
          const v = readU32be(b, o);
          new DataView(b.buffer).setUint32(o, v + deltaFor(v));
        }
      } else if (bx.type === 'co64') {
        const count = readU32be(b, bx.start + 12);
        for (let i = 0; i < count; i++) {
          const o = bx.start + 16 + i * 8;
          const v = readU32be(b, o) * 2 ** 32 + readU32be(b, o + 4);
          const nv = v + deltaFor(v);
          new DataView(b.buffer).setUint32(o, Math.floor(nv / 2 ** 32));
          new DataView(b.buffer).setUint32(o + 4, nv % 2 ** 32);
        }
      } else if (['trak', 'mdia', 'minf', 'stbl', 'edts'].includes(bx.type)) {
        walk(bx.start + bx.header, bx.end);
      }
    }
  };
  if (ascii(b, 4, 4) === 'trak') walk(8, b.length);
  return b;
}
