/**
 * Generate a character sheet PNG from a font file.
 *
 * Usage:
 *   npx tsx scripts/generate-sheet.ts [options]
 *
 * Options:
 *   --font <path>           Font file path (TTF/OTF/TTC)
 *                             [default: /System/Library/Fonts/Menlo.ttc]
 *   --family <name>         Font family name after registration  [default: Menlo]
 *   --size <n>              Font size in px  [default: 24]
 *   --cols <n>              Grid columns  [default: 10]
 *   --padding <n>           Extra px around each glyph inside its cell  [default: 2]
 *   --tones <n>             Number of intensity tiers  [default: 3]
 *   --tone-opacities <csv>  Comma-separated opacity per tier, 0–1, darkest first
 *                             [default: "1.0,0.5,0.2"]
 *   --output <path>         Output PNG path  [default: char-sheet.png]
 *   --labels <path>         Output JSON label map path  [default: char-sheet-labels.json]
 *
 * Multi-tone rationale (from the paper):
 *   The paper treats every intensity variant as a flat separate entry in the
 *   character set. The optimizer picks whichever glyph (including tone variants)
 *   minimises local loss — lighter tones provide smooth midtones and highlights
 *   that fully-opaque characters cannot reach. More tones = richer tonal range.
 *
 * Sheet layout:
 *   Tier 0 (darkest)  rows 0  … basRows-1
 *   Tier 1            rows basRows … 2*basRows-1
 *   …
 *   Total rows = basRows * numTones
 *   Pass --sheet-rows <total> to the main CLI.
 */

import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";

const { values } = parseArgs({
  options: {
    font: { type: "string", default: "/System/Library/Fonts/Menlo.ttc" },
    family: { type: "string", default: "Menlo" },
    size: { type: "string", default: "24" },
    cols: { type: "string", default: "10" },
    padding: { type: "string", default: "2" },
    tones: { type: "string", default: "3" },
    "tone-opacities": { type: "string" },
    output: { type: "string", default: "char-sheet.png" },
    labels: { type: "string", default: "char-sheet-labels.json" },
  },
  strict: true,
});

const fontPath = values.font!;
const family = values.family!;
const fontSize = parseInt(values.size!, 10);
const gridCols = parseInt(values.cols!, 10);
const padding = parseInt(values.padding!, 10);
const numTones = parseInt(values.tones!, 10);
const outputPath = values.output!;
const labelsPath = values.labels!;

// ── Resolve tone opacities ────────────────────────────────────────────────────

function defaultOpacities(n: number): number[] {
  if (n === 1) return [1.0];
  if (n === 2) return [1.0, 0.3];
  // For n >= 3: darkest=1.0, lightest=0.2, evenly spaced
  const opacities: number[] = [];
  for (let i = 0; i < n; i++) {
    opacities.push(1.0 - (i / (n - 1)) * 0.8);
  }
  return opacities;
}

const toneOpacities: number[] = values["tone-opacities"]
  ? values["tone-opacities"].split(",").map((s) => parseFloat(s.trim()))
  : defaultOpacities(numTones);

if (toneOpacities.length !== numTones) {
  console.error(
    `--tone-opacities must have exactly ${numTones} values (got ${toneOpacities.length})`,
  );
  process.exit(1);
}

// Human-readable tone label suffixes for the label map
function toneSuffix(toneIdx: number, total: number): string {
  if (total === 1) return "";
  if (total === 2) return toneIdx === 0 ? " [hard]" : " [soft]";
  if (total === 3) {
    return ["  [hard]", " [med]", " [soft]"][toneIdx] ?? ` [t${toneIdx}]`;
  }
  return ` [t${toneIdx}]`;
}

// ── Printable ASCII ───────────────────────────────────────────────────────────

const CHARS: string[] = [];
for (let cp = 32; cp <= 126; cp++) {
  CHARS.push(String.fromCodePoint(cp));
}

const baseRows = Math.ceil(CHARS.length / gridCols);
const totalRows = baseRows * numTones;

// ── Register font ─────────────────────────────────────────────────────────────

const registered = GlobalFonts.registerFromPath(fontPath, family);
if (!registered) {
  console.error(`Failed to register font from: ${fontPath}`);
  process.exit(1);
}
console.log(`Registered font "${family}" from ${fontPath}`);

// ── Measure cell dimensions ───────────────────────────────────────────────────

const probe = createCanvas(200, 200);
const pctx = probe.getContext("2d");
pctx.font = `${fontSize}px "${family}"`;

const advanceW = Math.ceil(pctx.measureText("M").width);

let ascent = 0;
let descent = 0;
for (const ch of CHARS) {
  if (ch === " ") continue;
  const m = pctx.measureText(ch);
  ascent = Math.max(ascent, m.actualBoundingBoxAscent ?? fontSize * 0.8);
  descent = Math.max(descent, m.actualBoundingBoxDescent ?? 0);
}
ascent = Math.ceil(ascent);
descent = Math.ceil(descent);

const cellW = advanceW + padding * 2;
const cellH = ascent + descent + padding * 2;

console.log(`Cell size: ${cellW}×${cellH} px`);
console.log(
  `Grid: ${gridCols} cols × ${totalRows} rows  (${baseRows} rows × ${numTones} tones)`,
);
console.log(
  `Tone opacities: ${toneOpacities.map((o) => `${Math.round(o * 100)}%`).join(", ")}`,
);

// ── Render the sheet ──────────────────────────────────────────────────────────

const canvas = createCanvas(cellW * gridCols, cellH * totalRows);
const ctx = canvas.getContext("2d");

ctx.fillStyle = "#ffffff";
ctx.fillRect(0, 0, canvas.width, canvas.height);

ctx.font = `${fontSize}px "${family}"`;
ctx.textBaseline = "alphabetic";

const labelMap: string[][] = [];

for (let toneIdx = 0; toneIdx < numTones; toneIdx++) {
  const opacity = toneOpacities[toneIdx]!;
  const suffix = toneSuffix(toneIdx, numTones);

  // Composite black ink at this opacity over a white background.
  // globalAlpha blends the drawn pixels with what's underneath (white),
  // producing a gray that represents reduced ink density.
  ctx.globalAlpha = opacity;
  ctx.fillStyle = "#000000";

  for (let r = 0; r < baseRows; r++) {
    const sheetRow = toneIdx * baseRows + r;
    labelMap.push([]);

    for (let c = 0; c < gridCols; c++) {
      const charIdx = r * gridCols + c;
      const char = CHARS[charIdx] ?? "";
      const label = char === "" ? "" : char === " " ? " " : `${char}${suffix}`;
      labelMap[sheetRow]!.push(label);

      if (char === "" || char === " ") continue;

      const x = c * cellW + padding;
      const y = sheetRow * cellH + padding + ascent;
      ctx.fillText(char, x, y);
    }
  }
}

// Reset alpha so the encode step isn't affected
ctx.globalAlpha = 1.0;

// ── Write outputs ─────────────────────────────────────────────────────────────

const pngBuffer = await canvas.encode("png");
await writeFile(outputPath, pngBuffer);
console.log(`\nWrote sheet → ${outputPath}`);

await writeFile(labelsPath, JSON.stringify(labelMap, null, 2), "utf8");
console.log(`Wrote labels → ${labelsPath}`);

console.log(`\nUse with the main CLI:`);
console.log(
  `  npx tsx src/main.ts --sheet ${outputPath} --sheet-cols ${gridCols} --sheet-rows ${totalRows} --target <photo> ...`,
);
