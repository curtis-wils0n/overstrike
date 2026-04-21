import sharp from "sharp";
import type { PixelBuffer } from "./types.js";

/**
 * Load an image file and return a normalized grayscale float buffer.
 * Converts uint8 [0, 255] → float [0, 1].
 */
export async function loadGrayscale(filePath: string): Promise<PixelBuffer> {
  const { data, info } = await sharp(filePath)
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const float = new Float32Array(info.width * info.height);
  for (let i = 0; i < float.length; i++) {
    float[i] = data[i]! / 255;
  }

  return { data: float, width: info.width, height: info.height };
}

/**
 * Bilinearly sample `src` at a fractional (sx, sy) coordinate.
 */
function bilinearSample(src: PixelBuffer, sx: number, sy: number): number {
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const x1 = Math.min(x0 + 1, src.width - 1);
  const y1 = Math.min(y0 + 1, src.height - 1);
  const tx = sx - x0;
  const ty = sy - y0;

  const { data, width } = src;
  const c00 = data[y0 * width + x0]!;
  const c10 = data[y0 * width + x1]!;
  const c01 = data[y1 * width + x0]!;
  const c11 = data[y1 * width + x1]!;

  return (
    c00 * (1 - tx) * (1 - ty) +
    c10 * tx * (1 - ty) +
    c01 * (1 - tx) * ty +
    c11 * tx * ty
  );
}

/**
 * Crop a region from `src` starting at fractional pixel offset (x, y),
 * then scale the result uniformly. Uses bilinear interpolation.
 *
 * @param x      Left edge offset in source pixels (may be fractional).
 * @param y      Top edge offset in source pixels (may be fractional).
 * @param width  Output width in pixels.
 * @param height Output height in pixels.
 * @param scale  Uniform scale factor applied after cropping (> 1 = zoom in).
 */
export function cropScale(
  src: PixelBuffer,
  x: number,
  y: number,
  width: number,
  height: number,
  scale: number,
): PixelBuffer {
  const out = new Float32Array(width * height);
  const invScale = 1 / scale;

  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const sx = x + col * invScale;
      const sy = y + row * invScale;
      const clampedSx = Math.max(0, Math.min(src.width - 1, sx));
      const clampedSy = Math.max(0, Math.min(src.height - 1, sy));
      out[row * width + col] = bilinearSample(src, clampedSx, clampedSy);
    }
  }

  return { data: out, width, height };
}

/**
 * Write a PixelBuffer to a PNG file.
 * Converts float [0, 1] → uint8 [0, 255].
 */
export async function saveGrayscale(
  buffer: PixelBuffer,
  filePath: string,
): Promise<void> {
  const uint8 = new Uint8Array(buffer.data.length);
  for (let i = 0; i < uint8.length; i++) {
    uint8[i] = Math.round(Math.max(0, Math.min(1, buffer.data[i]!)) * 255);
  }

  await sharp(Buffer.from(uint8.buffer), {
    raw: { width: buffer.width, height: buffer.height, channels: 1 },
  })
    .png()
    .toFile(filePath);
}

/**
 * Extract a rectangular sub-region from a PixelBuffer.
 * Always returns a copy (safe across any region shape).
 */
export function extractRegion(
  src: PixelBuffer,
  x: number,
  y: number,
  width: number,
  height: number,
): PixelBuffer {
  const out = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    const srcStart = (y + row) * src.width + x;
    const dstStart = row * width;
    out.set(src.data.subarray(srcStart, srcStart + width), dstStart);
  }
  return { data: out, width, height };
}
