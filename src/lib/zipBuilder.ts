/**
 * Zero-dependency pure-TypeScript ZIP archive builder (Store method + CRC32)
 * Used in static browser / Vercel mode to bundle multiple clips (.mp4 / .webm)
 * and/or subtitle files (.srt, .vtt, .txt, .json, .ass) into a single valid .zip file.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Bytes(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  name: string;
  data: Blob | Uint8Array | string;
}

export async function buildZipBlob(entries: ZipEntryInput[]): Promise<Blob> {
  const encoder = new TextEncoder();
  const localParts: BlobPart[] = [];
  const centralParts: Uint8Array[] = [];

  let offset = 0;
  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  const usedNames = new Set<string>();

  for (const entry of entries) {
    let safeName = entry.name.replace(/^\/+/, '').trim() || 'file';
    if (usedNames.has(safeName)) {
      const dotIdx = safeName.lastIndexOf('.');
      const stem = dotIdx > 0 ? safeName.slice(0, dotIdx) : safeName;
      const ext = dotIdx > 0 ? safeName.slice(dotIdx) : '';
      let counter = 2;
      while (usedNames.has(`${stem}_${counter}${ext}`)) {
        counter++;
      }
      safeName = `${stem}_${counter}${ext}`;
    }
    usedNames.add(safeName);

    const nameBytes = encoder.encode(safeName);
    let rawBytes: Uint8Array;
    if (typeof entry.data === 'string') {
      rawBytes = encoder.encode(entry.data);
    } else if (entry.data instanceof Blob) {
      rawBytes = new Uint8Array(await entry.data.arrayBuffer());
    } else {
      rawBytes = entry.data;
    }

    const crc = crc32Bytes(rawBytes);
    const size = rawBytes.byteLength;

    // Local File Header (30 bytes + filename)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // compression: 0 (store)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    const safePayloadCopy = new Uint8Array(rawBytes.byteLength);
    safePayloadCopy.set(rawBytes);
    localParts.push(lfh.buffer as ArrayBuffer, safePayloadCopy.buffer as ArrayBuffer);

    // Central Directory File Header (46 bytes + filename)
    const cdfh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdfh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdfh.set(nameBytes, 46);
    centralParts.push(cdfh);

    offset += lfh.length + size;
  }

  let cdSize = 0;
  for (const part of centralParts) {
    cdSize += part.length;
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, centralParts.length, true);
  ev.setUint16(10, centralParts.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const cdBuffers: BlobPart[] = centralParts.map((p) => {
    const copy = new Uint8Array(p.byteLength);
    copy.set(p);
    return copy.buffer as ArrayBuffer;
  });
  const eocdCopy = new Uint8Array(eocd.byteLength);
  eocdCopy.set(eocd);

  return new Blob([...localParts, ...cdBuffers, eocdCopy.buffer as ArrayBuffer], {
    type: 'application/zip',
  });
}
