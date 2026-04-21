import { saveGrayscale } from "./imageio.js";
import { compositeAll, getCell } from "./layers.js";
import { writeFile } from "node:fs/promises";
import type { CharacterSheet, LayerGrid, TypingInstruction } from "./types.js";

/**
 * Render the final composite image to disk as a PNG.
 */
export async function renderOutput(
  grid: LayerGrid,
  sheet: CharacterSheet,
  outputPath: string,
): Promise<void> {
  const composite = compositeAll(grid, sheet);
  await saveGrayscale(composite, outputPath);
}

/**
 * Extract ordered typing instructions from a finalized grid.
 * Sorted by layer (0→3), then row, then col.
 * Cells assigned to emptyGlyph (index -1) are omitted.
 */
export function extractInstructions(
  grid: LayerGrid,
  sheet: CharacterSheet,
): TypingInstruction[] {
  const instructions: TypingInstruction[] = [];

  for (const layer of grid.layers) {
    for (let row = 0; row < layer.rows; row++) {
      for (let col = 0; col < layer.cols; col++) {
        const gi = getCell(layer, row, col);
        if (gi === -1) continue;
        const glyph = sheet.glyphs[gi];
        if (!glyph) continue;
        instructions.push({
          layer: layer.index,
          row,
          col,
          glyphLabel: glyph.label,
          strikeVariant: glyph.strikeVariant,
        });
      }
    }
  }

  return instructions;
}

/**
 * Serialize typing instructions to a human-readable text format.
 * One line per instruction: "Layer N  Row R  Col C  [label] (variant)"
 */
export function formatInstructions(
  instructions: readonly TypingInstruction[],
): string {
  const lines = instructions.map(
    (inst) =>
      `Layer ${inst.layer}  Row ${String(inst.row).padStart(4)}  Col ${String(inst.col).padStart(4)}  [${inst.glyphLabel}] (${inst.strikeVariant})`,
  );
  return lines.join("\n");
}

/**
 * Write formatted typing instructions to a text file.
 */
export async function saveInstructions(
  instructions: readonly TypingInstruction[],
  outputPath: string,
): Promise<void> {
  const text = formatInstructions(instructions);
  await writeFile(outputPath, text, "utf8");
}
