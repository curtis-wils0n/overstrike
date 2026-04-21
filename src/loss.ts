import type { LossConfig, PixelBuffer } from "./types.js";

// ─── Basic metrics ─────────────────────────────────────────────────────────────

/** Mean Squared Error between two same-size pixel buffers. */
export function mse(predicted: PixelBuffer, target: PixelBuffer): number {
  const n = predicted.data.length;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const diff = predicted.data[i]! - target.data[i]!;
    sum += diff * diff;
  }
  return sum / n;
}

/**
 * Asymmetric MSE. Penalizes extra ink (predicted darker than target) more than
 * missing ink, since over-inking is visually noticeable and hard to reverse.
 *
 * k_i = (1 + a) if predicted[i] < target[i] (too little ink), else 1.
 *
 * Note: "too little ink" means the output is lighter than the target,
 * i.e., target pixel is darker than predicted → target[i] < predicted[i]
 * in the [0=black, 1=white] convention.
 * The paper penalizes (y_i - x_i) > 0 where y = target, x = predicted.
 * y_i - x_i > 0 → target > predicted → predicted is too dark (over-inked).
 * So k_i = 1+a when predicted[i] < target[i] i.e., we are over-inked.
 */
export function amse(
  predicted: PixelBuffer,
  target: PixelBuffer,
  asymmetryFactor: number,
): number {
  const n = predicted.data.length;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const diff = target.data[i]! - predicted.data[i]!;
    // diff > 0 → target brighter than predicted → we are over-inked
    const k = diff > 0 ? 1 + asymmetryFactor : 1;
    sum += diff * k * (diff * k);
  }
  return sum / n;
}

/** Peak Signal-to-Noise Ratio in dB. Returns Infinity when MSE = 0. */
export function psnr(predicted: PixelBuffer, target: PixelBuffer): number {
  const m = mse(predicted, target);
  if (m === 0) return Infinity;
  return 10 * Math.log10(1 / m);
}

// ─── SSIM ─────────────────────────────────────────────────────────────────────

/** Build a 1-D Gaussian kernel of the given size (sigma = 1.5, standard SSIM default). */
function gaussianKernel(size: number): Float32Array {
  const sigma = 1.5;
  const kernel = new Float32Array(size);
  const half = Math.floor(size / 2);
  let sum = 0;
  for (let i = 0; i < size; i++) {
    const x = i - half;
    kernel[i] = Math.exp(-(x * x) / (2 * sigma * sigma));
    sum += kernel[i]!;
  }
  for (let i = 0; i < size; i++) kernel[i] = kernel[i]! / sum;
  return kernel;
}

/** Cached 11-tap kernel — the only size used in practice. Avoids reallocation per ssim call. */
const KERNEL_11 = gaussianKernel(11);

/** Separable 1-D convolution along columns (horizontal pass). */
function convolveH(
  src: Float32Array,
  width: number,
  height: number,
  kernel: Float32Array,
): Float32Array {
  const half = Math.floor(kernel.length / 2);
  const dst = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let v = 0;
      for (let k = 0; k < kernel.length; k++) {
        const sx = Math.max(0, Math.min(width - 1, x + k - half));
        v += src[y * width + sx]! * kernel[k]!;
      }
      dst[y * width + x] = v;
    }
  }
  return dst;
}

/** Separable 1-D convolution along rows (vertical pass). */
function convolveV(
  src: Float32Array,
  width: number,
  height: number,
  kernel: Float32Array,
): Float32Array {
  const half = Math.floor(kernel.length / 2);
  const dst = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let v = 0;
      for (let k = 0; k < kernel.length; k++) {
        const sy = Math.max(0, Math.min(height - 1, y + k - half));
        v += src[sy * width + x]! * kernel[k]!;
      }
      dst[y * width + x] = v;
    }
  }
  return dst;
}

function gaussianBlur(
  src: Float32Array,
  width: number,
  height: number,
  kernel: Float32Array,
): Float32Array {
  return convolveV(
    convolveH(src, width, height, kernel),
    width,
    height,
    kernel,
  );
}

/**
 * Structural Similarity Index.
 * Computed with an 11×11 Gaussian kernel (σ = 1.5).
 * Constants: C1 = 0.01², C2 = 0.03² (standard SSIM constants for [0,1] range).
 * Returns a value in [-1, 1] where 1 = identical.
 */
export function ssim(a: PixelBuffer, b: PixelBuffer, windowSize = 11): number {
  const { width, height } = a;
  const n = width * height;
  const kernel = windowSize === 11 ? KERNEL_11 : gaussianKernel(windowSize);

  const muA = gaussianBlur(a.data, width, height, kernel);
  const muB = gaussianBlur(b.data, width, height, kernel);

  // Compute element-wise products for variance/covariance
  const aaSrc = new Float32Array(n);
  const bbSrc = new Float32Array(n);
  const abSrc = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    aaSrc[i] = a.data[i]! * a.data[i]!;
    bbSrc[i] = b.data[i]! * b.data[i]!;
    abSrc[i] = a.data[i]! * b.data[i]!;
  }

  const muAA = gaussianBlur(aaSrc, width, height, kernel);
  const muBB = gaussianBlur(bbSrc, width, height, kernel);
  const muAB = gaussianBlur(abSrc, width, height, kernel);

  const C1 = 0.01 * 0.01;
  const C2 = 0.03 * 0.03;

  let total = 0;
  for (let i = 0; i < n; i++) {
    const mA = muA[i]!;
    const mB = muB[i]!;
    const sigmaAA = muAA[i]! - mA * mA;
    const sigmaBB = muBB[i]! - mB * mB;
    const sigmaAB = muAB[i]! - mA * mB;

    const num = (2 * mA * mB + C1) * (2 * sigmaAB + C2);
    const den = (mA * mA + mB * mB + C1) * (sigmaAA + sigmaBB + C2);
    total += num / den;
  }

  return total / n;
}

// ─── Combined loss ─────────────────────────────────────────────────────────────

/**
 * Compute loss per the configured mode.
 *   "mse"       → standard MSE
 *   "amse"      → asymmetric MSE
 *   "amse+ssim" → (1 - SSIM) * AMSE  (primary paper metric)
 */
export function computeLoss(
  predicted: PixelBuffer,
  target: PixelBuffer,
  config: LossConfig,
): number {
  switch (config.mode) {
    case "mse":
      return mse(predicted, target);
    case "amse":
      return amse(predicted, target, config.asymmetryFactor);
    case "amse+ssim": {
      const a = amse(predicted, target, config.asymmetryFactor);
      const s = ssim(predicted, target, config.ssimWindowSize);
      return (1 - s) * a;
    }
  }
}

/**
 * Compute the loss delta when a region's composite changes.
 * delta > 0 means the new composite is better (lower loss).
 *
 * @param predictedRegion  The newly composited region buffer.
 * @param targetRegion     The corresponding slice of the target image.
 * @param oldRegionLoss    The region's loss before the change.
 */
export function computeRegionLossDelta(
  predictedRegion: PixelBuffer,
  targetRegion: PixelBuffer,
  oldRegionLoss: number,
  config: LossConfig,
): { delta: number; newLoss: number } {
  const newLoss = computeLoss(predictedRegion, targetRegion, config);
  return { delta: oldRegionLoss - newLoss, newLoss };
}
