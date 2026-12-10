/**
 * Just enough PNG for screenshots: decode a non-interlaced PNG (any bit depth), shrink it, and encode it again. Every
 * platform's screenshot tool writes PNG, so doing the resizing here keeps it the same everywhere and needs no
 * image library. A local model pays for every pixel it is shown, so screenshots are shrunk before it sees them.
 */
import { deflateSync, inflateSync } from 'node:zlib';

export interface Bitmap {
  width: number;
  height: number;
  /** RGB, 3 bytes per pixel, rows top to bottom. */
  rgb: Buffer;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Width and height from the header, without decoding the picture. */
export function pngSize(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || !png.subarray(0, 8).equals(SIGNATURE)) throw new Error('Not a PNG image');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

export function decodePng(png: Buffer): Bitmap {
  const { width, height } = pngSize(png);
  let at = 8;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | undefined;
  const idat: Buffer[] = [];
  while (at + 8 <= png.length) {
    const len = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      depth = data[8]!;
      colorType = data[9]!;
      interlace = data[12]!;
    } else if (type === 'PLTE') palette = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (![1, 2, 4, 8, 16].includes(depth)) throw new Error(`PNG bit depth ${depth} is not supported`);
  if (interlace) throw new Error('Interlaced PNG is not supported');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`PNG colour type ${colorType} is not supported`);
  if (colorType === 3 && !palette) throw new Error('Palette PNG without a palette');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = Math.ceil((width * channels * depth) / 8);
  const bpp = Math.max(1, (channels * depth) >> 3); // bytes per pixel, for the filters
  const max = (1 << Math.min(depth, 8)) - 1;
  // Sample `s` of pixel `x` in an unfiltered line, scaled to 0-255 (16-bit keeps its high byte).
  const sample = (line: Buffer, x: number, s: number): number => {
    if (depth === 8) return line[x * channels + s]!;
    if (depth === 16) return line[(x * channels + s) * 2]!;
    const bit = (x * channels + s) * depth;
    const v = (line[bit >> 3]! >> (8 - depth - (bit & 7))) & max;
    return colorType === 3 ? v : Math.round((v * 255) / max);
  };
  const rgb = Buffer.alloc(width * height * 3);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    unfilter(filter, line, prev, bpp);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      if (colorType === 2 || colorType === 6) {
        rgb[o] = sample(line, x, 0);
        rgb[o + 1] = sample(line, x, 1);
        rgb[o + 2] = sample(line, x, 2);
      } else if (colorType === 3) {
        const i = sample(line, x, 0) * 3;
        rgb[o] = palette![i] ?? 0;
        rgb[o + 1] = palette![i + 1] ?? 0;
        rgb[o + 2] = palette![i + 2] ?? 0;
      } else rgb[o] = rgb[o + 1] = rgb[o + 2] = sample(line, x, 0);
    }
    prev = line;
  }
  return { width, height, rgb };
}

function unfilter(filter: number, line: Buffer, prev: Buffer, bpp: number): void {
  for (let i = 0; i < line.length; i++) {
    const a = i >= bpp ? line[i - bpp]! : 0;
    const b = prev[i]!;
    const c = i >= bpp ? prev[i - bpp]! : 0;
    let add = 0;
    if (filter === 1) add = a;
    else if (filter === 2) add = b;
    else if (filter === 3) add = (a + b) >> 1;
    else if (filter === 4) {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    } else if (filter !== 0) throw new Error(`Bad PNG filter ${filter}`);
    line[i] = (line[i]! + add) & 0xff;
  }
}

/** Shrink by averaging each output pixel's source area (sharp text stays readable at moderate scales). */
export function shrink(src: Bitmap, width: number, height: number): Bitmap {
  if (width >= src.width && height >= src.height) return src;
  const out = Buffer.alloc(width * height * 3);
  const sx = src.width / width;
  const sy = src.height / height;
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0;
      let g = 0;
      let b = 0;
      for (let yy = y0; yy < y1; yy++)
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * src.width + xx) * 3;
          r += src.rgb[i]!;
          g += src.rgb[i + 1]!;
          b += src.rgb[i + 2]!;
        }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * width + x) * 3;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
    }
  }
  return { width, height, rgb: out };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function encodePng(bmp: Bitmap): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(bmp.width, 0);
  ihdr.writeUInt32BE(bmp.height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = bmp.width * 3;
  const raw = Buffer.alloc((stride + 1) * bmp.height);
  // Filter "up" on every row: screenshots are full of flat areas, which it turns into zeros that compress well.
  for (let y = 0; y < bmp.height; y++) {
    raw[y * (stride + 1)] = 2;
    for (let i = 0; i < stride; i++) {
      const cur = bmp.rgb[y * stride + i]!;
      const up = y ? bmp.rgb[(y - 1) * stride + i]! : 0;
      raw[y * (stride + 1) + 1 + i] = (cur - up) & 0xff;
    }
  }
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The size a screenshot is shown at: the longer side at most `maxSide`, the shape kept. */
export function fitWithin(width: number, height: number, maxSide: number): { width: number; height: number } {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
