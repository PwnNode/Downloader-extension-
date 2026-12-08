const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function createPng(width, height, drawFn) {
  const buffer = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const [r, g, b, a] = drawFn(x, y, width, height);
      buffer[idx] = Math.round(Math.max(0, Math.min(255, r)));
      buffer[idx + 1] = Math.round(Math.max(0, Math.min(255, g)));
      buffer[idx + 2] = Math.round(Math.max(0, Math.min(255, b)));
      buffer[idx + 3] = Math.round(Math.max(0, Math.min(255, a)));
    }
  }

  const rawScanlines = Buffer.alloc(height * (width * 4 + 1));
  let scanlineIdx = 0;
  for (let y = 0; y < height; y++) {
    rawScanlines[scanlineIdx++] = 0; // Filter: none
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rawScanlines[scanlineIdx++] = buffer[idx];
      rawScanlines[scanlineIdx++] = buffer[idx + 1];
      rawScanlines[scanlineIdx++] = buffer[idx + 2];
      rawScanlines[scanlineIdx++] = buffer[idx + 3];
    }
  }

  const compressed = zlib.deflateSync(rawScanlines);

  function crc32(buf) {
    let crc = -1;
    for (let i = 0; i < buf.length; i++) {
      let byte = buf[i];
      for (let j = 0; j < 8; j++) {
        crc = (crc >>> 1) ^ (((crc ^ byte) & 1) ? 0xEDB88320 : 0);
        byte >>>= 1;
      }
    }
    return (crc ^ -1) >>> 0;
  }

  function makeChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([signature, makeChunk('IHDR', ihdr), makeChunk('IDAT', compressed), makeChunk('IEND', Buffer.alloc(0))]);
}

// 3D sphere shader with light source from top-left
function renderSphere(px, py, cx, cy, r, baseR, baseG, baseB) {
  const dx = px - cx;
  const dy = py - cy;
  const distSq = dx * dx + dy * dy;
  const rSq = r * r;
  if (distSq > rSq) return null;

  const dist = Math.sqrt(distSq);
  // normal z
  const nz = Math.sqrt(Math.max(0, rSq - distSq)) / r;
  const nx = dx / r;
  const ny = dy / r;

  // light direction from top-left: (-0.577, -0.577, 0.577)
  const lx = -0.5;
  const ly = -0.6;
  const lz = 0.62;
  const dot = Math.max(0, -(nx * lx + ny * ly) + nz * lz);

  // ambient + diffuse
  const ambient = 0.25;
  const diffuse = dot * 0.75;
  const intensity = ambient + diffuse;

  // specular highlight
  const hx = nx - lx;
  const hy = ny - ly;
  const hz = nz + lz;
  const hlen = Math.sqrt(hx * hx + hy * hy + hz * hz);
  const specDot = Math.max(0, (nx * (hx / hlen) + ny * (hy / hlen) + nz * (hz / hlen)));
  const spec = Math.pow(specDot, 18) * 0.85;

  // edge antialiasing
  const edgeDist = r - dist;
  const alpha = Math.min(1, Math.max(0, edgeDist * 1.5));

  const red = Math.min(255, baseR * intensity + spec * 255);
  const green = Math.min(255, baseG * intensity + spec * 255);
  const blue = Math.min(255, baseB * intensity + spec * 255);

  return [red, green, blue, alpha * 255];
}

function drawIcon(x, y, w, h) {
  const nx = x / w;
  const ny = y / h;

  // Three iconic balls in DownloadHelper layout:
  // Ball 1: Top-Left (Blue)
  // Ball 2: Top-Right (Yellow/Amber)
  // Ball 3: Bottom-Center (Red)
  const radius = w * 0.28;
  const b1 = renderSphere(x, y, w * 0.32, h * 0.36, radius, 37, 99, 235);    // Blue #2563eb
  const b2 = renderSphere(x, y, w * 0.68, h * 0.36, radius, 245, 158, 11);  // Amber #f59e0b
  const b3 = renderSphere(x, y, w * 0.50, h * 0.66, radius, 239, 68, 68);   // Red #ef4444

  // Composite spheres with depth
  let res = [0, 0, 0, 0];

  function blendOver(dst, src) {
    if (!src) return dst;
    const sa = src[3] / 255;
    const da = dst[3] / 255;
    const outA = sa + da * (1 - sa);
    if (outA <= 0) return [0, 0, 0, 0];
    const r = (src[0] * sa + dst[0] * da * (1 - sa)) / outA;
    const g = (src[1] * sa + dst[1] * da * (1 - sa)) / outA;
    const b = (src[2] * sa + dst[2] * da * (1 - sa)) / outA;
    return [r, g, b, outA * 255];
  }

  // Draw b1, b2 then b3 in front
  res = blendOver(res, b1);
  res = blendOver(res, b2);
  res = blendOver(res, b3);

  // Overlay an elegant subtle white download arrow in center for larger sizes (>= 32)
  if (w >= 32) {
    const cx = w * 0.50;
    const cy = h * 0.52;
    const aw = w * 0.18;
    const ah = h * 0.22;
    
    // arrow shaft
    const shaftX = Math.abs(x - cx) <= (w * 0.04);
    const shaftY = (y >= cy - ah * 0.7) && (y <= cy + ah * 0.2);
    // arrow head
    const headDy = y - (cy + ah * 0.1);
    const headDx = Math.abs(x - cx);
    const head = headDy >= 0 && headDy <= (ah * 0.6) && headDx <= ((ah * 0.6 - headDy) * 0.9);

    if (shaftX && shaftY || head) {
      // White arrow with subtle drop shadow
      return [255, 255, 255, 245];
    }
  }

  return res;
}

const outDir = path.resolve(__dirname);
[16, 32, 48, 128].forEach(size => {
  const buf = createPng(size, size, drawIcon);
  fs.writeFileSync(path.join(outDir, `icon${size}.png`), buf);
  console.log(`Generated icon${size}.png (${buf.length} bytes)`);
});
