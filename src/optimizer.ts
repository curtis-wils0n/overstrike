import { extractRegion } from "./imageio.js";
import {
  blendGlyphOnBase,
  cellBounds,
  compositeRegionExcluding,
  getCell,
  setCell,
} from "./layers.js";
import { computeLoss } from "./loss.js";
import type {
  CharacterSheet,
  Layer,
  LayerGrid,
  LossConfig,
  OptimizerConfig,
  PixelBuffer,
} from "./types.js";

/**
 * Metropolis acceptance probability.
 * Returns 1 when delta >= 0 (improvement), else exp(delta / temperature).
 */
export function acceptanceProbability(
  delta: number,
  temperature: number,
): number {
  if (delta >= 0) return 1;
  return Math.exp(delta / temperature);
}

/** Fisher-Yates shuffle (in-place). */
function shuffleIndices(arr: number[], rng: () => number): void {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
}

/** Simple seeded LCG PRNG (xorshift32 variant). Returns a () => number in [0, 1). */
function makePrng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/**
 * Evaluate each glyph candidate for a single cell and commit the best one found.
 * Returns the region loss after any assignment change.
 *
 * Hot-path optimisation: precomputes the composite of all OTHER cells once, then
 * blends each candidate into a scratch buffer — eliminating O(numCandidates)
 * full compositeRegion calls per cell.
 */
function optimizeCell(
  grid: LayerGrid,
  layer: Layer,
  row: number,
  col: number,
  target: PixelBuffer,
  sheet: CharacterSheet,
  lossConfig: LossConfig,
  temperature: number,
  greedyOnly: boolean,
  rng: () => number,
  glyphOrderScratch: number[], // reused across calls; shuffled in-place here
): number {
  const { x, y, width, height } = cellBounds(
    layer,
    row,
    col,
    grid.cellWidth,
    grid.cellHeight,
  );

  const cx = Math.max(0, x);
  const cy = Math.max(0, y);
  const cw = Math.min(width, grid.canvasWidth - cx);
  const ch = Math.min(height, grid.canvasHeight - cy);
  if (cw <= 0 || ch <= 0) return 0;

  const targetRegion = extractRegion(target, cx, cy, cw, ch);

  // Precompute the constant contribution of all OTHER cells to this region.
  // This is computed once; each candidate glyph is then blended on top cheaply.
  const base = compositeRegionExcluding(
    grid,
    sheet,
    cx,
    cy,
    cw,
    ch,
    layer.index,
    row,
    col,
  );

  // Scratch buffer: reused for every candidate blend — no per-candidate allocation.
  const scratch = new Float32Array(cw * ch);
  const scratchBuf: PixelBuffer = { data: scratch, width: cw, height: ch };

  // Glyph origin in region-local coordinates (x >= cx always for our layer origins)
  const gpx = x - cx;
  const gpy = y - cy;

  const currentGlyphIdx = getCell(layer, row, col);
  const currentGlyph =
    currentGlyphIdx === -1 ? sheet.emptyGlyph : sheet.glyphs[currentGlyphIdx]!;

  blendGlyphOnBase(scratch, base, currentGlyph.bitmap, gpx, gpy, cw, ch);
  let currentLoss = computeLoss(scratchBuf, targetRegion, lossConfig);

  shuffleIndices(glyphOrderScratch, rng);

  for (const gi of glyphOrderScratch) {
    if (gi === currentGlyphIdx) continue;

    const candidate = sheet.glyphs[gi];
    if (!candidate) continue;

    blendGlyphOnBase(scratch, base, candidate.bitmap, gpx, gpy, cw, ch);
    const newLoss = computeLoss(scratchBuf, targetRegion, lossConfig);
    const delta = currentLoss - newLoss;

    const accept = greedyOnly
      ? delta > 0
      : rng() < acceptanceProbability(delta, temperature);

    if (accept) {
      setCell(layer, row, col, gi);
      return newLoss;
    }
  }

  return currentLoss;
}

/**
 * Run a single greedy sweep over all cells in all four layers.
 * For each cell, assign the glyph that minimizes local loss (no SA acceptance).
 * Returns total loss after the sweep.
 */
export function greedySweep(
  grid: LayerGrid,
  target: PixelBuffer,
  sheet: CharacterSheet,
  lossConfig: LossConfig,
): number {
  const rng = makePrng(42);
  const glyphOrderScratch = Array.from(
    { length: sheet.glyphs.length },
    (_, i) => i,
  );
  let totalLoss = 0;

  for (const layer of grid.layers) {
    for (let row = 0; row < layer.rows; row++) {
      for (let col = 0; col < layer.cols; col++) {
        totalLoss += optimizeCell(
          grid,
          layer,
          row,
          col,
          target,
          sheet,
          lossConfig,
          0,
          true,
          rng,
          glyphOrderScratch,
        );
      }
    }
  }

  return totalLoss;
}

/**
 * Run the full simulated annealing optimization loop.
 * Mutates the grid in place and returns the final total loss.
 *
 * Temperature schedule (from the paper):
 *   T₀ = 1e-2, cooling = 1e-4 per cell visit,
 *   reheat to reheatingFactor × T when T reaches 0.
 *
 * @param onCycleEnd  Optional progress callback (cycle, loss, temperature).
 */
export async function optimize(
  grid: LayerGrid,
  target: PixelBuffer,
  sheet: CharacterSheet,
  config: OptimizerConfig,
  onCycleEnd?: (
    cycle: number,
    loss: number,
    temperature: number,
  ) => void | Promise<void>,
  onProgress?: (cellsDone: number, totalCells: number, cycle: number) => void,
): Promise<number> {
  const rng =
    config.seed !== undefined ? makePrng(config.seed) : makePrng(Date.now());
  const { lossConfig, maxCycles, greedyOnly } = config;

  let temperature = config.initialTemperature;
  // Single scratch array reused across all cell visits — eliminates per-cell array spread
  const glyphOrderScratch = Array.from(
    { length: sheet.glyphs.length },
    (_, i) => i,
  );

  const positions: Array<{ layerIdx: number; row: number; col: number }> = [];
  for (let li = 0; li < grid.layers.length; li++) {
    const layer = grid.layers[li]!;
    for (let r = 0; r < layer.rows; r++) {
      for (let c = 0; c < layer.cols; c++) {
        positions.push({ layerIdx: li, row: r, col: c });
      }
    }
  }

  const totalCells = positions.length;
  const posOrder = Array.from({ length: totalCells }, (_, i) => i);
  const progressInterval = Math.max(1, Math.floor(totalCells / 20)); // report every ~5%
  let totalLoss = 0;

  for (let cycle = 0; cycle < maxCycles; cycle++) {
    shuffleIndices(posOrder, rng);
    totalLoss = 0;

    for (let i = 0; i < totalCells; i++) {
      const { layerIdx, row, col } = positions[posOrder[i]!]!;
      const layer = grid.layers[layerIdx]!;

      totalLoss += optimizeCell(
        grid,
        layer,
        row,
        col,
        target,
        sheet,
        lossConfig,
        temperature,
        greedyOnly,
        rng,
        glyphOrderScratch,
      );

      temperature -= config.coolingRate;
      if (temperature <= 0) {
        temperature = config.reheatingFactor * config.initialTemperature;
      }

      if (onProgress && i % progressInterval === 0) {
        onProgress(i, totalCells, cycle);
      }
    }

    await onCycleEnd?.(cycle, totalLoss, temperature);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  return totalLoss;
}
