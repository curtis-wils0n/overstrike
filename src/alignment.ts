import { cropScale } from "./imageio.js";
import { initLayerGrid } from "./layers.js";
import { psnr, ssim } from "./loss.js";
import { greedySweep } from "./optimizer.js";
import { compositeAll } from "./layers.js";
import type {
  AlignmentConfig,
  AlignmentCrop,
  CharacterSheet,
  LayerGrid,
  LossConfig,
  PixelBuffer,
} from "./types.js";

/**
 * Generate all trial crop configurations.
 * The paper uses {0, 0.25, 0.5, 0.75}^3 = 64 combinations.
 *
 * x = a * cellWidth, y = b * cellHeight, scale = (c + n) / n
 * where n = number of character columns that fit the target at scale 1.
 */
export function generateTrialCrops(
  config: AlignmentConfig,
  sheet: CharacterSheet,
  targetWidth: number,
): AlignmentCrop[] {
  const n = Math.floor(targetWidth / sheet.cellWidth);
  const crops: AlignmentCrop[] = [];

  for (const a of config.aValues) {
    for (const b of config.bValues) {
      for (const c of config.cValues) {
        crops.push({
          offsetX: a * sheet.cellWidth,
          offsetY: b * sheet.cellHeight,
          scale: (c + n) / n,
        });
      }
    }
  }

  return crops;
}

/**
 * Run one greedy sweep for a single crop trial and return its score.
 * Score = SSIM * ssimWeight + PSNR * psnrWeight (paper: 4 and 1).
 *
 * The greedy sweep uses plain AMSE (not AMSE+SSIM) for per-cell candidate
 * evaluation — SSIM's Gaussian blurs are too expensive to run on every glyph
 * candidate across 64 trials. SSIM is only computed once at the end on the
 * final composite to produce the alignment score.
 */
export async function scoreAlignment(
  crop: AlignmentCrop,
  target: PixelBuffer,
  sheet: CharacterSheet,
  config: AlignmentConfig,
): Promise<{ crop: AlignmentCrop; score: number; grid: LayerGrid }> {
  // Compute output canvas size from the crop/scale
  const croppedW = Math.round((target.width - crop.offsetX) / crop.scale);
  const croppedH = Math.round((target.height - crop.offsetY) / crop.scale);

  // Snap canvas to whole character cells
  const canvasW = Math.floor(croppedW / sheet.cellWidth) * sheet.cellWidth;
  const canvasH = Math.floor(croppedH / sheet.cellHeight) * sheet.cellHeight;

  if (canvasW <= 0 || canvasH <= 0) {
    return { crop, score: -Infinity, grid: initLayerGrid(sheet, 1, 1) };
  }

  // Crop and scale the target to match the canvas
  const croppedTarget = cropScale(
    target,
    crop.offsetX,
    crop.offsetY,
    canvasW,
    canvasH,
    crop.scale,
  );

  const grid = initLayerGrid(sheet, canvasW, canvasH);

  // Use AMSE (not AMSE+SSIM) during the sweep — SSIM is too expensive to run
  // per-cell per-glyph across 64 trials. The final score uses SSIM once.
  const sweepLossConfig: LossConfig = {
    mode: "amse",
    asymmetryFactor: 1.5,
  };

  greedySweep(grid, croppedTarget, sheet, sweepLossConfig);

  const composite = compositeAll(grid, sheet);
  const s = ssim(composite, croppedTarget);
  const p = psnr(composite, croppedTarget);
  const score = s * config.ssimWeight + p * config.psnrWeight;

  return { crop, score, grid };
}

/**
 * Run all 64 alignment trials and return the crop and grid with the highest score.
 *
 * @param onProgress  Optional callback fired after each trial with
 *                    (trialIndex, total, score, bestScoreSoFar).
 */
export async function autoAlign(
  target: PixelBuffer,
  sheet: CharacterSheet,
  config: AlignmentConfig,
  onProgress?: (
    trial: number,
    total: number,
    score: number,
    best: number,
  ) => void,
): Promise<{ bestCrop: AlignmentCrop; bestGrid: LayerGrid }> {
  const crops = generateTrialCrops(config, sheet, target.width);

  let bestScore = -Infinity;
  let bestCrop = crops[0]!;
  let bestGrid = initLayerGrid(sheet, 1, 1);

  for (let i = 0; i < crops.length; i++) {
    const result = await scoreAlignment(crops[i]!, target, sheet, config);
    if (result.score > bestScore) {
      bestScore = result.score;
      bestCrop = result.crop;
      bestGrid = result.grid;
    }
    onProgress?.(i, crops.length, result.score, bestScore);
  }

  return { bestCrop, bestGrid };
}
