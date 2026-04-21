import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { autoAlign } from "./alignment.js";
import { parseCharacterSheet } from "./charsheet.js";
import { loadGrayscale } from "./imageio.js";
import { optimize } from "./optimizer.js";
import {
  extractInstructions,
  renderOutput,
  saveInstructions,
} from "./output.js";
import type {
  AlignmentConfig,
  LossConfig,
  OptimizerConfig,
  PipelineConfig,
} from "./types.js";

const USAGE = `
Usage: overstrike [options]

Required:
  --target <path>               Input photograph (JPEG/PNG/TIFF)
  --sheet <path>                Character sheet image
  --sheet-cols <n>              Number of columns in the sheet grid
  --sheet-rows <n>              Number of rows in the sheet grid

Optional:
  --output-image <path>         Output PNG path          (default: output.png)
  --output-instructions <path>  Output text path         (default: instructions.txt)
  --max-cycles <n>              SA cycles                (default: 30)
  --asymmetry <n>               AMSE asymmetry (pass 1)  (default: 1.5)
  --loss-mode <mode>            mse|amse|amse+ssim       (default: amse+ssim)
  --seed <n>                    RNG seed for reproducibility
  --export-dir <path>           Export a PNG after every SA cycle into this folder
  --no-render                   Skip writing output image
  --verbose                     Print per-cycle loss to stdout
  --help                        Show this message
`.trim();

function parseCliArgs(): PipelineConfig {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      sheet: { type: "string" },
      "sheet-cols": { type: "string" },
      "sheet-rows": { type: "string" },
      "output-image": { type: "string" },
      "output-instructions": { type: "string" },
      "max-cycles": { type: "string" },
      asymmetry: { type: "string" },
      "loss-mode": { type: "string" },
      seed: { type: "string" },
      "export-dir": { type: "string" },
      render: { type: "boolean", default: true },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    strict: true,
  });

  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const missing: string[] = [];
  if (!values.target) missing.push("--target");
  if (!values.sheet) missing.push("--sheet");
  if (!values["sheet-cols"]) missing.push("--sheet-cols");
  if (!values["sheet-rows"]) missing.push("--sheet-rows");
  if (missing.length > 0) {
    console.error(
      `Missing required arguments: ${missing.join(", ")}\n\n${USAGE}`,
    );
    process.exit(1);
  }

  const sheetCols = parseInt(values["sheet-cols"]!, 10);
  const sheetRows = parseInt(values["sheet-rows"]!, 10);
  const maxCycles = parseInt(values["max-cycles"] ?? "30", 10);
  const asymmetry = parseFloat(values.asymmetry ?? "1.5");
  const lossMode = (values["loss-mode"] ?? "amse") as LossConfig["mode"];
  const seed =
    values.seed !== undefined ? parseInt(values.seed, 10) : undefined;

  if (isNaN(sheetCols) || sheetCols < 1) {
    console.error("--sheet-cols must be a positive integer");
    process.exit(1);
  }
  if (isNaN(sheetRows) || sheetRows < 1) {
    console.error("--sheet-rows must be a positive integer");
    process.exit(1);
  }
  if (!["mse", "amse", "amse+ssim"].includes(lossMode)) {
    console.error("--loss-mode must be one of: mse, amse, amse+ssim");
    process.exit(1);
  }

  const alignmentConfig: AlignmentConfig = {
    aValues: [0, 0.25, 0.5, 0.75],
    bValues: [0, 0.25, 0.5, 0.75],
    cValues: [0, 0.25, 0.5, 0.75],
    ssimWeight: 4,
    psnrWeight: 1,
  };

  const lossConfigPass1: LossConfig = {
    mode: lossMode,
    asymmetryFactor: asymmetry,
  };

  const optimizerConfig: OptimizerConfig = {
    maxCycles,
    initialTemperature: 1e-2,
    coolingRate: 1e-4,
    reheatingFactor: 1e-1,
    lossConfig: lossConfigPass1,
    propagateNeighborUpdates: true,
    greedyOnly: false,
    ...(seed !== undefined && { seed }),
  };

  return {
    targetImagePath: values.target!,
    charSheetPath: values.sheet!,
    sheetCols,
    sheetRows,
    outputImagePath: values["output-image"] ?? "output.png",
    outputInstructionsPath: values["output-instructions"] ?? "instructions.txt",
    alignmentConfig,
    optimizerConfig,
    renderOutput: values.render ?? true,
  };
}

async function run(config: PipelineConfig): Promise<void> {
  const exportDir = process.argv[process.argv.indexOf("--export-dir") + 1] as
    | string
    | undefined;

  console.log("Loading target image…");
  const target = await loadGrayscale(config.targetImagePath);
  console.log(`  ${target.width}×${target.height} px`);

  console.log("Loading character sheet…");
  const sheetBuffer = await loadGrayscale(config.charSheetPath);
  const sheet = parseCharacterSheet(
    sheetBuffer,
    config.sheetCols,
    config.sheetRows,
  );
  console.log(
    `  ${sheet.glyphs.length} glyphs (${sheet.cellWidth}×${sheet.cellHeight} px each)`,
  );

  if (exportDir) {
    await mkdir(exportDir, { recursive: true });
    console.log(`Export frames → ${exportDir}/`);
  }

  console.log("Running auto-alignment (64 crops)…");
  const alignProgress = (
    trial: number,
    total: number,
    score: number,
    best: number,
  ) => {
    process.stdout.write(
      `\r  Trial ${trial + 1}/${total}  score=${score.toFixed(4)}  best=${best.toFixed(4)}`,
    );
  };
  const { bestCrop, bestGrid } = await autoAlign(
    target,
    sheet,
    config.alignmentConfig,
    alignProgress,
  );
  process.stdout.write("\n");
  console.log(
    `  Best crop: offsetX=${bestCrop.offsetX.toFixed(1)} offsetY=${bestCrop.offsetY.toFixed(1)} scale=${bestCrop.scale.toFixed(3)}`,
  );

  // Global frame counter so pass 1 and pass 2 frames sort together chronologically
  let frameIndex = 0;

  const makeOnCycleEnd = (passLabel: string) => {
    let cycleStart = Date.now();
    return async (cycle: number, loss: number, temp: number) => {
      process.stdout.write("\r" + " ".repeat(72) + "\r");
      console.log(
        `  [${passLabel}] cycle ${cycle + 1}/${config.optimizerConfig.maxCycles}  loss=${loss.toFixed(6)}  T=${temp.toExponential(2)}`,
      );
      cycleStart = Date.now();

      if (exportDir) {
        const frameName = `frame-${String(frameIndex).padStart(4, "0")}-${passLabel}-cycle-${String(cycle + 1).padStart(3, "0")}.png`;
        await renderOutput(bestGrid, sheet, join(exportDir, frameName));
        frameIndex++;
      }
    };
  };

  let cycleStart = Date.now();
  const onProgress = (cellsDone: number, totalCells: number, cycle: number) => {
    const elapsed = (Date.now() - cycleStart) / 1000;
    const rate = cellsDone / Math.max(elapsed, 0.001);
    const remaining = (totalCells - cellsDone) / Math.max(rate, 0.001);
    process.stdout.write(
      `\r  cycle ${cycle + 1}  ${cellsDone}/${totalCells} cells  ${rate.toFixed(0)} cells/s  ETA ${remaining.toFixed(0)}s   `,
    );
  };

  console.log("Optimizing (pass 1)…");
  cycleStart = Date.now();
  await optimize(
    bestGrid,
    target,
    sheet,
    config.optimizerConfig,
    makeOnCycleEnd("p1"),
    onProgress,
  );
  process.stdout.write("\n");

  console.log("Optimizing (pass 2, gap fill)…");
  cycleStart = Date.now();
  const pass2Config: OptimizerConfig = {
    ...config.optimizerConfig,
    lossConfig: { ...config.optimizerConfig.lossConfig, asymmetryFactor: 0.1 },
  };
  await optimize(
    bestGrid,
    target,
    sheet,
    pass2Config,
    makeOnCycleEnd("p2"),
    onProgress,
  );
  process.stdout.write("\n");

  if (config.renderOutput) {
    console.log(`Writing output image → ${config.outputImagePath}`);
    await renderOutput(bestGrid, sheet, config.outputImagePath);
  }

  console.log(`Writing typing instructions → ${config.outputInstructionsPath}`);
  const instructions = extractInstructions(bestGrid, sheet);
  await saveInstructions(instructions, config.outputInstructionsPath);

  console.log(`Done. ${instructions.length} characters across 4 layers.`);
}

const config = parseCliArgs();
run(config).catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
