// Core format logic for dynamic-photo conversion.
// Pure byte manipulation, no DOM: runs in browser and Node (tests).
// Formats: Google/Samsung/etc Motion Photo (JPEG + embedded MP4),
// Apple Live Photo pair (JPEG MakerNote AssetIdentifier + MOV content identifier).

export const te = new TextEncoder();
export const td = new TextDecoder('utf-8', { fatal: false });

export function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
export function u32be(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; }
export function readU32be(b, o) { return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(o); }
export function ascii(b, o, len) { return td.decode(b.subarray(o, o + len)); }
export function indexOfBytes(hay, needle, from = 0) {
  outer: for (let i = from; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}
export function uuidv4() {
  const b = new Uint8Array(16);
  (globalThis.crypto || {}).getRandomValues ? crypto.getRandomValues(b) : b.forEach((_, i) => b[i] = Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`.toUpperCase();
}

// ---------- JPEG ----------
export function isJpeg(b) { return b.length > 3 && b[0] === 0xff && b[1] === 0xd8; }

// Parse JPEG header segments up to SOS. Returns segments [{marker,start,end,dataStart}]
// and primaryLength = offset just past EOI (FFD9) of the primary image.
export function parseJpeg(b) {
  if (!isJpeg(b)) throw new Error('不是 JPEG 文件');
  const segments = [];
  let pos = 2, sosStart = -1;
  while (pos + 4 <= b.length) {
    if (b[pos] !== 0xff) break;
    let marker = b[pos + 1];
    while (marker === 0xff) { pos++; marker = b[pos + 1]; } // padding
    if (marker === 0xd9) { pos += 2; break; }
    if (marker === 0xda) { sosStart = pos; break; } // SOS: scan data follows
    const len = (b[pos + 2] << 8) | b[pos + 3];
    if (len < 2 || pos + 2 + len > b.length) break;
    segments.push({ marker, start: pos, end: pos + 2 + len, dataStart: pos + 4 });
    pos += 2 + len;
  }
  let primaryLength = b.length;
  if (sosStart >= 0) {
    // Entropy-coded data stuffs 0xFF as 0xFF00, so FFD9 only occurs at EOI.
    for (let i = sosStart + 2; i + 1 < b.length; i++) {
      if (b[i] === 0xff && b[i + 1] === 0xd9) { primaryLength = i + 2; break; }
    }
  } else if (pos > 2) primaryLength = pos;
  return { segments, primaryLength };
}

const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
export function getXmp(b, parsed) {
  for (const s of parsed.segments) {
    if (s.marker === 0xe1 && ascii(b, s.dataStart, XMP_HEADER.length) === XMP_HEADER) {
      return td.decode(b.subarray(s.dataStart + XMP_HEADER.length, s.end));
    }
  }
  return null;
}
export function stripXmp(b) {
  const parsed = parseJpeg(b);
  const parts = [b.subarray(0, 2)];
  let cursor = 2;
  for (const s of parsed.segments) {
    if (s.marker === 0xe1 && ascii(b, s.dataStart, XMP_HEADER.length) === XMP_HEADER) {
      parts.push(b.subarray(cursor, s.start));
      cursor = s.end;
    }
  }
  parts.push(b.subarray(cursor, parsed.primaryLength));
  return concatBytes(parts);
}
function app1Segment(payload) {
  const len = payload.length + 2;
  if (len > 0xffff) throw new Error('APP1 段过大');
  return concatBytes([new Uint8Array([0xff, 0xe1, len >> 8, len & 0xff]), payload]);
}
export function insertAfterSoi(jpeg, segment) {
  return concatBytes([jpeg.subarray(0, 2), segment, jpeg.subarray(2)]);
}

// ---------- Motion Photo (Android) ----------
function xmpAttr(xmp, name) {
  const m = xmp.match(new RegExp(name.replace(/[:]/g, '\\:') + '\\s*=\\s*"([^"]*)"'));
  return m ? m[1] : null;
}
export function parseMotionPhoto(b) {
  // Returns {isMotion, videoStart, videoLength, presentationTimestampUs, flavor} or null-ish
  if (!isJpeg(b)) return { isMotion: false };
  const parsed = parseJpeg(b);
  const xmp = getXmp(b, parsed);
  let presentationTimestampUs = null;
  if (xmp) {
    const ts = xmpAttr(xmp, 'GCamera:MotionPhotoPresentationTimestampUs') ??
               xmpAttr(xmp, 'GCamera:MicroVideoPresentationTimestampUs');
    if (ts != null && Number(ts) >= 0) presentationTimestampUs = Number(ts);
    // Container Directory (Motion Photo V2)
    const items = [...xmp.matchAll(/<Container:Item\b([^>]*)\/>/g)].map(m => m[1]);
    for (const attrs of items) {
      const semantic = (attrs.match(/Item:Semantic="([^"]*)"/) || [])[1];
      if (semantic === 'MotionPhoto') {
        const length = Number((attrs.match(/Item:Length="(\d+)"/) || [])[1]);
        const padding = Number((attrs.match(/Item:Padding="(\d+)"/) || [])[1] || 0);
        if (length > 0 && length <= b.length) {
          return { isMotion: true, flavor: 'container', videoStart: b.length - padding - length,
                   videoLength: length, presentationTimestampUs, primaryLength: parsed.primaryLength };
        }
      }
    }
    // Legacy MicroVideo (Pixel 2/3 era): offset counted from end of file
    const micro = xmpAttr(xmp, 'GCamera:MicroVideoOffset');
    if (micro != null && Number(micro) > 0 && Number(micro) < b.length) {
      const start = b.length - Number(micro);
      return { isMotion: true, flavor: 'microvideo', videoStart: start,
               videoLength: Number(micro), presentationTimestampUs, primaryLength: parsed.primaryLength };
    }
    if (xmpAttr(xmp, 'GCamera:MotionPhoto') === '1' || xmpAttr(xmp, 'GCamera:MicroVideo') === '1') {
      // Declared but no usable offset: fall through to ftyp scan
    } else if (!/MotionPhoto|MicroVideo/.test(xmp)) {
      // No declaration; still try ftyp scan for Samsung etc. below
    }
  }
  // Fallback: scan for an MP4 ftyp box after the primary image EOI
  // (Samsung Motion Photo and other vendors append MP4 without Google XMP).
  const scanFrom = Math.max(parsed.primaryLength, 0);
  for (let i = scanFrom; i + 12 <= b.length; i++) {
    if (ascii(b, i + 4, 4) === 'ftyp') {
      const boxSize = readU32be(b, i);
      if (boxSize >= 8 && boxSize <= b.length - i) {
        return { isMotion: true, flavor: xmp ? 'declared-scan' : 'appended-scan',
                 videoStart: i, videoLength: b.length - i,
                 presentationTimestampUs, primaryLength: parsed.primaryLength };
      }
    }
  }
  return { isMotion: false, primaryLength: parsed.primaryLength };
}

// Trim trailing vendor trailers (e.g. Samsung SEF) after the last complete MP4 box.
export function trimMp4(b) {
  let pos = 0, lastGood = 0;
  while (pos + 8 <= b.length) {
    let size = readU32be(b, pos);
    const type = ascii(b, pos + 4, 4);
    if (!/^[\x20-\x7e]{4}$/.test(type)) break;
    let header = 8;
    if (size === 1) { // 64-bit largesize
      const hi = readU32be(b, pos + 8), lo = readU32be(b, pos + 12);
      size = hi * 2 ** 32 + lo; header = 16;
    } else if (size === 0) size = b.length - pos; // box extends to EOF
    if (size < header || pos + size > b.length) break;
    pos += size; lastGood = pos;
  }
  return lastGood > 0 ? b.subarray(0, lastGood) : b;
}

export function extractMotionPhoto(b) {
  const info = parseMotionPhoto(b);
  if (!info.isMotion) return null;
  const still = stripXmp(b.subarray(0, info.primaryLength));
  const video = trimMp4(b.subarray(info.videoStart, info.videoStart + info.videoLength));
  return { still, video: new Uint8Array(video), ...info };
}

export function buildMotionPhoto(jpegIn, mp4, coverTimeSec = 0) {
  const jpeg = stripXmp(jpegIn);
  const tsUs = Math.max(0, Math.round(coverTimeSec * 1e6));
  // Google Motion Photo 1.0: Primary Item Length is 0 (length derived by
  // parsing the image), Padding 0 for JPEG. Legacy MicroVideo fields are
  // written alongside for older readers (Xiaomi/Pixel legacy, third-party).
  const xmp =
`<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="LiveBridge">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:GCamera="http://ns.google.com/photos/1.0/camera/"
    xmlns:Container="http://ns.google.com/photos/1.0/container/"
    xmlns:Item="http://ns.google.com/photos/1.0/container/item/"
    GCamera:MotionPhoto="1"
    GCamera:MotionPhotoVersion="1"
    GCamera:MotionPhotoPresentationTimestampUs="${tsUs}"
    GCamera:MicroVideo="1"
    GCamera:MicroVideoVersion="1"
    GCamera:MicroVideoOffset="${mp4.length}"
    GCamera:MicroVideoPresentationTimestampUs="${tsUs}">
   <Container:Directory>
    <rdf:Seq>
     <rdf:li><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/></rdf:li>
     <rdf:li><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${mp4.length}"/></rdf:li>
    </rdf:Seq>
   </Container:Directory>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>`;
  const seg = app1Segment(concatBytes([te.encode(XMP_HEADER), te.encode(xmp)]));
  return concatBytes([insertAfterSoi(jpeg, seg), mp4]);
}

// ---------- Apple Live Photo ----------
const UUID_RE = /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/;

// Read AssetIdentifier from a JPEG's Apple MakerNote (best effort, also
// accepts any UUID string inside the EXIF APP1 segment).
export function readJpegAssetId(b) {
  if (!isJpeg(b)) return null;
  const parsed = parseJpeg(b);
  for (const s of parsed.segments) {
    if (s.marker === 0xe1 && ascii(b, s.dataStart, 6) === 'Exif\0\0') {
      const text = td.decode(b.subarray(s.dataStart, s.end));
      const m = text.match(UUID_RE);
      if (m) return m[0].toUpperCase();
    }
  }
  return null;
}

// Build EXIF APP1 with Apple MakerNote carrying ContentIdentifier (tag 0x0011).
// MakerNote layout follows the documented Apple format: "Apple iOS\0" +
// version 0x0001 + "MM" big-endian TIFF-like IFD; value offsets are relative
// to the start of the MakerNote header.
export function buildAppleExifSegment(uuid) {
  const uuidBytes = te.encode(uuid + '\0');
  // MakerNote: header 14 bytes ("Apple iOS\0" 10 + ver 2 + "MM" 2),
  // then IFD: count(2) + 1 entry(12) + next(4), then UUID string.
  const mnHeader = concatBytes([te.encode('Apple iOS\0'), new Uint8Array([0, 1]), te.encode('MM')]);
  const mnIfdOffset = mnHeader.length; // 14
  const uuidOffsetInMn = mnIfdOffset + 2 + 12 + 4; // 32
  const mn = new Uint8Array(uuidOffsetInMn + uuidBytes.length);
  mn.set(mnHeader, 0);
  const dv = new DataView(mn.buffer);
  dv.setUint16(mnIfdOffset, 1);                    // entry count
  dv.setUint16(mnIfdOffset + 2, 0x0011);           // ContentIdentifier
  dv.setUint16(mnIfdOffset + 4, 2);                // type ASCII
  dv.setUint32(mnIfdOffset + 6, uuidBytes.length); // count
  dv.setUint32(mnIfdOffset + 10, uuidOffsetInMn);  // offset from MakerNote start
  dv.setUint32(mnIfdOffset + 14, 0);               // next IFD
  mn.set(uuidBytes, uuidOffsetInMn);

  // TIFF (little endian): header 8, IFD0 (ExifIFD pointer only), ExifIFD,
  // then MakerNote. Make/Model are not required for pairing.
  const ifd0Off = 8, ifd0Size = 2 + 1 * 12 + 4;
  const exifOff = ifd0Off + ifd0Size, exifSize = 2 + 1 * 12 + 4;
  const mnOff = exifOff + exifSize;
  const tiff = new Uint8Array(mnOff + mn.length);
  const tv = new DataView(tiff.buffer);
  tiff.set(te.encode('II'), 0); tv.setUint16(2, 42, true); tv.setUint32(4, ifd0Off, true);
  tv.setUint16(ifd0Off, 1, true);
  const entry = (at, tag, type, count, value) => {
    tv.setUint16(at, tag, true); tv.setUint16(at + 2, type, true);
    tv.setUint32(at + 4, count, true); tv.setUint32(at + 8, value, true);
  };
  entry(ifd0Off + 2, 0x8769, 4, 1, exifOff);
  tv.setUint32(ifd0Off + 14, 0, true);
  tv.setUint16(exifOff, 1, true);
  entry(exifOff + 2, 0x927c, 7, mn.length, mnOff);
  tv.setUint32(exifOff + 14, 0, true);
  tiff.set(mn, mnOff);
  return app1Segment(concatBytes([te.encode('Exif\0\0'), tiff]));
}

export function buildLiveStill(jpegIn, uuid) {
  // Drop existing EXIF/XMP APP1 segments, insert ours.
  const parsed = parseJpeg(jpegIn);
  const parts = [jpegIn.subarray(0, 2)];
  let cursor = 2;
  for (const s of parsed.segments) {
    if (s.marker === 0xe1) { parts.push(jpegIn.subarray(cursor, s.start)); cursor = s.end; }
  }
  parts.push(jpegIn.subarray(cursor, parsed.primaryLength));
  const clean = concatBytes(parts);
  return insertAfterSoi(clean, buildAppleExifSegment(uuid));
}
