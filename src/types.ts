// ─── Pixel Buffer ─────────────────────────────────────────────────────────────

/**
 * A 2D grayscale image stored as a contiguous Float32Array.
 * Values normalized to [0, 1] where 0 = black, 1 = white.
 * Pixel at (x, y) lives at index: y * width + x
 */
export interface PixelBuffer {
  readonly data: Float32Array;
  readonly width: number;
  readonly height: number;
}

// ─── Glyphs ───────────────────────────────────────────────────────────────────

/**
 * A single extracted glyph from the character sheet.
 */
export interface Glyph {
  readonly label: string;
  readonly bitmap: PixelBuffer;
  readonly cellWidth: number;
  readonly cellHeight: number;
  /** Ink intensity variant from typewriter strike force. */
  readonly strikeVariant: "soft" | "normal" | "hard";
  /** Row index in the character sheet grid; -1 for the synthetic empty glyph. */
  readonly sheetRow: number;
  /** Column index in the character sheet grid; -1 for the synthetic empty glyph. */
  readonly sheetCol: number;
}

/**
 * The full parsed character sheet.
 */
export interface CharacterSheet {
  readonly glyphs: readonly Glyph[];
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly cols: number;
  readonly rows: number;
  /** Synthetic all-white glyph representing "no character typed". */
  readonly emptyGlyph: Glyph;
}

// ─── Layers ───────────────────────────────────────────────────────────────────

/**
 * Layer index 0–3, corresponding to four half-cell offset grids:
 *   0 → origin (0, 0)
 *   1 → origin (½·cellWidth, 0)
 *   2 → origin (0, ½·cellHeight)
 *   3 → origin (½·cellWidth, ½·cellHeight)
 */
export type LayerIndex = 0 | 1 | 2 | 3;

/**
 * One character grid layer.
 * `assignments` is a flat row-major Int32Array of glyph indices into
 * CharacterSheet.glyphs; -1 means the cell holds emptyGlyph.
 */
export interface Layer {
  readonly index: LayerIndex;
  readonly originX: number;
  readonly originY: number;
  readonly rows: number;
  readonly cols: number;
  assignments: Int32Array;
}

/**
 * All four layers plus shared canvas dimensions.
 */
export interface LayerGrid {
  readonly layers: readonly [Layer, Layer, Layer, Layer];
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
}

// ─── Loss ─────────────────────────────────────────────────────────────────────

export interface LossConfig {
  readonly mode: "mse" | "amse" | "amse+ssim";
  /**
   * Asymmetry factor `a` in AMSE.
   * Paper recommends: pass 1 → 1.5 (aggressive), pass 2 → 0.1 (gap fill).
   */
  readonly asymmetryFactor: number;
  /** Gaussian window side length for SSIM (default 11). */
  readonly ssimWindowSize?: number;
}

// ─── Optimizer ────────────────────────────────────────────────────────────────

export interface OptimizerConfig {
  readonly maxCycles: number;
  readonly initialTemperature: number;
  readonly coolingRate: number;
  readonly reheatingFactor: number;
  readonly lossConfig: LossConfig;
  readonly propagateNeighborUpdates: boolean;
  /** Run a pure greedy pass with no probabilistic acceptance (used in alignment). */
  readonly greedyOnly: boolean;
  readonly seed?: number;
}

// ─── Alignment ────────────────────────────────────────────────────────────────

export interface AlignmentCrop {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly scale: number;
}

export interface AlignmentConfig {
  readonly aValues: readonly number[];
  readonly bValues: readonly number[];
  readonly cValues: readonly number[];
  /** Score = SSIM × ssimWeight + PSNR × psnrWeight. Paper uses 4 and 1. */
  readonly ssimWeight: number;
  readonly psnrWeight: number;
}

// ─── Output ───────────────────────────────────────────────────────────────────

export interface TypingInstruction {
  readonly layer: LayerIndex;
  readonly row: number;
  readonly col: number;
  readonly glyphLabel: string;
  readonly strikeVariant: Glyph["strikeVariant"];
}

// ─── Pipeline ─────────────────────────────────────────────────────────────────

export interface PipelineConfig {
  readonly targetImagePath: string;
  readonly charSheetPath: string;
  readonly sheetCols: number;
  readonly sheetRows: number;
  readonly outputImagePath: string;
  readonly outputInstructionsPath: string;
  readonly alignmentConfig: AlignmentConfig;
  readonly optimizerConfig: OptimizerConfig;
  readonly renderOutput: boolean;
}
