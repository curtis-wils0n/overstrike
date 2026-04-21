import type {
  CharacterSheet,
  Layer,
  LayerGrid,
  LayerIndex,
  PixelBuffer,
} from "./types.js";

/** Pixel offsets for each of the four layers, as fractions of cell dimensions. */
const LAYER_OFFSETS: readonly [number, number][] = [
  [0, 0],
  [0.5, 0],
  [0, 0.5],
  [0.5, 0.5],
];

/**
 * Build the initial four-layer grid for a given canvas size.
 * All cells start as -1 (emptyGlyph).
 */
export function initLayerGrid(
  sheet: CharacterSheet,
  canvasWidth: number,
  canvasHeight: number,
): LayerGrid {
  const { cellWidth, cellHeight } = sheet;

  const layers = LAYER_OFFSETS.map(([fx, fy], index) => {
    const originX = fx * cellWidth;
    const originY = fy * cellHeight;
    // Number of full cells that fit after the layer origin
    const cols = Math.ceil((canvasWidth - originX) / cellWidth);
    const rows = Math.ceil((canvasHeight - originY) / cellHeight);
    const layer: Layer = {
      index: index as LayerIndex,
      originX,
      originY,
      rows: Math.max(0, rows),
      cols: Math.max(0, cols),
      assignments: new Int32Array(Math.max(0, rows) * Math.max(0, cols)).fill(
        -1,
      ),
    };
    return layer;
  }) as [Layer, Layer, Layer, Layer];

  return { layers, cellWidth, cellHeight, canvasWidth, canvasHeight };
}

/**
 * Return the pixel bounding box of a single cell in a layer.
 */
export function cellBounds(
  layer: Layer,
  row: number,
  col: number,
  cellWidth: number,
  cellHeight: number,
): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.round(layer.originX + col * cellWidth),
    y: Math.round(layer.originY + row * cellHeight),
    width: cellWidth,
    height: cellHeight,
  };
}

/** Read the glyph index assigned to a cell (-1 = empty). */
export function getCell(layer: Layer, row: number, col: number): number {
  return layer.assignments[row * layer.cols + col]!;
}

/** Assign a glyph index to a cell (-1 for empty). */
export function setCell(
  layer: Layer,
  row: number,
  col: number,
  glyphIndex: number,
): void {
  layer.assignments[row * layer.cols + col] = glyphIndex;
}

/**
 * Composite a single glyph into `canvas` at pixel position (px, py)
 * using multiplicative blending, clamped to canvas bounds.
 */
function blendGlyphInto(
  canvas: Float32Array,
  canvasWidth: number,
  canvasHeight: number,
  glyph: PixelBuffer,
  px: number,
  py: number,
): void {
  for (let gy = 0; gy < glyph.height; gy++) {
    const cy = py + gy;
    if (cy < 0 || cy >= canvasHeight) continue;
    for (let gx = 0; gx < glyph.width; gx++) {
      const cx = px + gx;
      if (cx < 0 || cx >= canvasWidth) continue;
      const ci = cy * canvasWidth + cx;
      canvas[ci]! *= glyph.data[gy * glyph.width + gx]!;
    }
  }
}

/**
 * Composite all four layers into a single float buffer via multiplicative blending.
 * All-white canvas (1.0) is the identity; each layer's glyphs darken pixels.
 */
export function compositeAll(
  grid: LayerGrid,
  sheet: CharacterSheet,
): PixelBuffer {
  const { canvasWidth, canvasHeight, cellWidth, cellHeight } = grid;
  const canvas = new Float32Array(canvasWidth * canvasHeight).fill(1);

  for (const layer of grid.layers) {
    for (let row = 0; row < layer.rows; row++) {
      for (let col = 0; col < layer.cols; col++) {
        const gi = getCell(layer, row, col);
        const glyph = gi === -1 ? sheet.emptyGlyph : sheet.glyphs[gi];
        if (!glyph) continue;
        const px = Math.round(layer.originX + col * cellWidth);
        const py = Math.round(layer.originY + row * cellHeight);
        blendGlyphInto(canvas, canvasWidth, canvasHeight, glyph.bitmap, px, py);
      }
    }
  }

  return { data: canvas, width: canvasWidth, height: canvasHeight };
}

/**
 * Composite only the portion of all layers that overlaps the given pixel region.
 * Used by the optimizer to cheaply re-evaluate loss after a single cell change.
 */
export function compositeRegion(
  grid: LayerGrid,
  sheet: CharacterSheet,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
): PixelBuffer {
  const canvas = new Float32Array(rw * rh).fill(1);

  for (const layer of grid.layers) {
    for (let row = 0; row < layer.rows; row++) {
      for (let col = 0; col < layer.cols; col++) {
        const px = Math.round(layer.originX + col * grid.cellWidth);
        const py = Math.round(layer.originY + row * grid.cellHeight);

        // Skip cells that don't overlap the query region
        if (px + grid.cellWidth <= rx || px >= rx + rw) continue;
        if (py + grid.cellHeight <= ry || py >= ry + rh) continue;

        const gi = getCell(layer, row, col);
        const glyph = gi === -1 ? sheet.emptyGlyph : sheet.glyphs[gi];
        if (!glyph) continue;

        // Paint into the local (region-offset) canvas
        for (let gy = 0; gy < glyph.bitmap.height; gy++) {
          const cy = py + gy - ry;
          if (cy < 0 || cy >= rh) continue;
          for (let gx = 0; gx < glyph.bitmap.width; gx++) {
            const cx = px + gx - rx;
            if (cx < 0 || cx >= rw) continue;
            canvas[cy * rw + cx]! *=
              glyph.bitmap.data[gy * glyph.bitmap.width + gx]!;
          }
        }
      }
    }
  }

  return { data: canvas, width: rw, height: rh };
}

/**
 * Composite all layer contributions to a region, EXCLUDING one specific cell.
 * Returns a raw Float32Array (region-local, all-white base × other cells).
 *
 * This is the hot-path optimisation for the optimizer inner loop: when evaluating
 * glyph candidates for cell (excludeLayer, excludeRow, excludeCol), the contributions
 * of every OTHER cell are constant. Precomputing them once and then blending each
 * candidate in reduces compositeRegion calls from O(numCandidates) to O(1) per cell.
 */
export function compositeRegionExcluding(
  grid: LayerGrid,
  sheet: CharacterSheet,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  excludeLayerIndex: LayerIndex,
  excludeRow: number,
  excludeCol: number,
): Float32Array {
  const canvas = new Float32Array(rw * rh).fill(1);

  for (const layer of grid.layers) {
    for (let row = 0; row < layer.rows; row++) {
      for (let col = 0; col < layer.cols; col++) {
        if (
          layer.index === excludeLayerIndex &&
          row === excludeRow &&
          col === excludeCol
        )
          continue;

        const px = Math.round(layer.originX + col * grid.cellWidth);
        const py = Math.round(layer.originY + row * grid.cellHeight);

        if (px + grid.cellWidth <= rx || px >= rx + rw) continue;
        if (py + grid.cellHeight <= ry || py >= ry + rh) continue;

        const gi = getCell(layer, row, col);
        const glyph = gi === -1 ? sheet.emptyGlyph : sheet.glyphs[gi];
        if (!glyph) continue;

        for (let gy = 0; gy < glyph.bitmap.height; gy++) {
          const cy = py + gy - ry;
          if (cy < 0 || cy >= rh) continue;
          for (let gx = 0; gx < glyph.bitmap.width; gx++) {
            const cx = px + gx - rx;
            if (cx < 0 || cx >= rw) continue;
            canvas[cy * rw + cx]! *=
              glyph.bitmap.data[gy * glyph.bitmap.width + gx]!;
          }
        }
      }
    }
  }

  return canvas;
}

/**
 * Copy `base` into `dst` (in-place) then multiply a single glyph into `dst`.
 * `glyphPx` and `glyphPy` are the glyph origin in region-local pixel coordinates.
 * Both `base` and `dst` are flat Float32Arrays of length rw × rh.
 */
export function blendGlyphOnBase(
  dst: Float32Array,
  base: Float32Array,
  glyph: PixelBuffer,
  glyphPx: number,
  glyphPy: number,
  rw: number,
  rh: number,
): void {
  dst.set(base);
  for (let gy = 0; gy < glyph.height; gy++) {
    const cy = glyphPy + gy;
    if (cy < 0 || cy >= rh) continue;
    for (let gx = 0; gx < glyph.width; gx++) {
      const cx = glyphPx + gx;
      if (cx < 0 || cx >= rw) continue;
      dst[cy * rw + cx]! *= glyph.data[gy * glyph.width + gx]!;
    }
  }
}

/**
 * Find all (layerIndex, row, col) cells across all four layers whose bounding
 * boxes overlap the given pixel region.
 */
export function overlappingCells(
  grid: LayerGrid,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
): Array<{ layerIndex: LayerIndex; row: number; col: number }> {
  const result: Array<{ layerIndex: LayerIndex; row: number; col: number }> =
    [];

  for (const layer of grid.layers) {
    // Compute the range of cells that could overlap the region
    const colMin = Math.max(
      0,
      Math.floor((rx - layer.originX) / grid.cellWidth),
    );
    const colMax = Math.min(
      layer.cols - 1,
      Math.ceil((rx + rw - layer.originX) / grid.cellWidth),
    );
    const rowMin = Math.max(
      0,
      Math.floor((ry - layer.originY) / grid.cellHeight),
    );
    const rowMax = Math.min(
      layer.rows - 1,
      Math.ceil((ry + rh - layer.originY) / grid.cellHeight),
    );

    for (let row = rowMin; row <= rowMax; row++) {
      for (let col = colMin; col <= colMax; col++) {
        result.push({ layerIndex: layer.index, row, col });
      }
    }
  }

  return result;
}
