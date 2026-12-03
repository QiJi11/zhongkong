// 头像图片原始尺寸解析（WebP / PNG / JPEG / GIF）与按裁切算有效像素，不依赖第三方库。
import fs from 'node:fs';
import path from 'node:path';

const HEADER_BYTES = 65536;
const cache = new Map(); // file -> { mtimeMs, size, dims }

export function parseImageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;

  // WebP: RIFF....WEBP + (VP8X | VP8L | VP8 )
  if (buf.length >= 25 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L' && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf.toString('ascii', 12, 16) === 'IHDR'
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // GIF87a / GIF89a
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // JPEG: FF D8 ... SOFn
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i];
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        i++;
        continue;
      }
      if (i + 2 >= buf.length) break;
      const len = buf.readUInt16BE(i + 1);
      if (len < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && i + 7 < buf.length) {
        const height = buf.readUInt16BE(i + 4);
        const width = buf.readUInt16BE(i + 6);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      i += 1 + len;
    }
  }

  return null;
}

export function imageSize(filePath) {
  try {
    const st = fs.statSync(filePath);
    const hit = cache.get(filePath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.dims;
    const len = Math.min(st.size, HEADER_BYTES);
    if (len < 10) return null;
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(len);
    try {
      fs.readSync(fd, buf, 0, len, 0);
    } finally {
      fs.closeSync(fd);
    }
    const dims = parseImageSize(buf);
    cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, dims });
    return dims;
  } catch {
    return null;
  }
}

// 按裁切参数算圆形头像可见区域的原图有效像素宽（cover 取短边，缩放% 取 原图宽 / (缩放% / 100)）
export function cropPixels(size, crop) {
  if (!size?.width || !size?.height) return null;
  const [scale] = crop || ['cover'];
  if (scale === 'cover') return Math.min(size.width, size.height);
  const n = Number(scale);
  return Number.isFinite(n) && n > 0 ? Math.round(size.width / (n / 100)) : null;
}

export function avatarEntryMeta(dir, file, entry, head, fullUrl) {
  const fullSize = imageSize(path.join(dir, file));
  const headFile = head?.file ? path.basename(head.file) : null;
  const headSize = headFile ? imageSize(path.join(dir, headFile)) : null;
  const faceCrop = head ? head.crop || ['cover', 50, 50] : entry?.face || ['cover', 50, 20];
  const faceSize = head ? headSize : fullSize;
  const facePixels = cropPixels(faceSize, faceCrop);
  const out = {};
  if (fullSize) out.size = fullSize;
  if (faceSize) out.faceSize = faceSize;
  if (facePixels) out.facePixels = facePixels;
  if (head && fullSize && fullUrl) {
    const fallbackCrop = entry?.face || ['cover', 50, 20];
    const fallbackPixels = cropPixels(fullSize, fallbackCrop);
    if (fallbackPixels && (!facePixels || fallbackPixels > facePixels)) {
      out.faceFallback = { url: fullUrl, crop: fallbackCrop, pixels: fallbackPixels };
    }
  }
  return out;
}
