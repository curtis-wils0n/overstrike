import { extractRegion } from "./imageio.js";
import type { CharacterSheet, Glyph, PixelBuffer } from "./types.js";

/**
 * Build a synthetic all-white Glyph representing "no character typed".
 * Multiplying by it is an identity operation in the compositor.
 */
export function makeEmptyGlyph(cellWidth: number, cellHeight: number): Glyph {
  const bitmap: PixelBuffer = {
    data: new Float32Array(cellWidth * cellHeight).fill(1),
    width: cellWidth,
    height: cellHeight,
  };
  return {
    label: "",
    bitmap,
    cellWidth,
    cellHeight,
    strikeVariant: "normal",
    sheetRow: -1,
    sheetCol: -1,
  };
}

/**
 * Parse a character sheet image into a CharacterSheet.
 *
 * Divides `sheetBuffer` into a uniform (rows × cols) grid and extracts each
 * cell as a Glyph. Labels default to the row-major position string
 * "(r,c)" unless `labelMap` provides overrides.
 *
 * @param sheetBuffer  Grayscale float buffer of the full sheet.
 * @param cols         Number of character columns in the grid.
 * @param rows         Number of character rows in the grid.
 * @param labelMap     Optional 2-D array [row][col] → label string.
 */
export function parseCharacterSheet(
  sheetBuffer: PixelBuffer,
  cols: number,
  rows: number,
  labelMap?: ReadonlyArray<ReadonlyArray<string>>,
): CharacterSheet {
  const cellWidth = Math.floor(sheetBuffer.width / cols);
  const cellHeight = Math.floor(sheetBuffer.height / rows);

  const glyphs: Glyph[] = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const bitmap = extractRegion(
        sheetBuffer,
        c * cellWidth,
        r * cellHeight,
        cellWidth,
        cellHeight,
      );
      const label = labelMap?.[r]?.[c] ?? `(${r},${c})`;
      glyphs.push({
        label,
        bitmap,
        cellWidth,
        cellHeight,
        strikeVariant: "normal",
        sheetRow: r,
        sheetCol: c,
      });
    }
  }

  const emptyGlyph = makeEmptyGlyph(cellWidth, cellHeight);

  return { glyphs, cellWidth, cellHeight, cols, rows, emptyGlyph };
}

/**
 * Return all glyphs whose bitmap mean intensity is below `threshold`.
 * Cells above the threshold are considered effectively blank (near-white).
 *
 * @param threshold Mean intensity cutoff in [0, 1]; cells with mean > threshold
 *                  are excluded (considered blank/white).
 */
export function filterBlankGlyphs(sheet: CharacterSheet, threshold: number): Glyph[] {
  return sheet.glyphs.filter((glyph) => {
    const { data } = glyph.bitmap;
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i]!;
    const mean = sum / data.length;
    return mean < threshold;
  });
}

/**
 * Compute the mean ink density of a glyph (lower = more ink).
 */
export function glyphMeanIntensity(glyph: Glyph): number {
  const { data } = glyph.bitmap;
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum += data[i]!;
  return sum / data.length;
}
