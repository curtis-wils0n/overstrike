# overstrike

A TypeScript implementation of the algorithm in:

> **Algorithmic Typewriter Art: Can 1000 Words Paint a Picture?**
> Jules Kuehn and David Mould, Carleton University.
> *Graphics Interface 2021*, Article 13. [Proceedings page](https://graphicsinterface.org/proceedings/gi2021/gi2021-13/) · [PDF](https://graphicsinterface.org/wp-content/uploads/gi2021-13.pdf)

Reproduce a grayscale photograph as **typewriter art** — a grid of overstruck characters whose multiplicative ink blend approximates the target image. The pipeline outputs both a rendered PNG preview and a text file of typing instructions a human (or a robot) could execute on a real typewriter.

The paper's central trick is to type four overlapping layers of characters, with each layer's origin offset by half a character horizontally, vertically, or both. Combined with strike-force tonal variation, multiplicative compositing of these layers gets effective spatial resolution well below the size of a single character cell — the paper claims "less than 1/16 of a character" in high-contrast regions.

![example output](output-example.png)

---

## How it works

```
target photo
    │
    ▼
┌───────────────┐    ┌──────────────────┐    ┌──────────────────────┐
│ load + gray   │ →  │ parse char sheet │ →  │ auto-align (64 crops)│
└───────────────┘    └──────────────────┘    └──────────────────────┘
                                                       │
                                                       ▼
                                       ┌───────────────────────────────┐
                                       │ pass 1: SA, AMSE (a=1.5)      │
                                       │ pass 2: SA, AMSE (a=0.1) +    │
                                       │         SSIM gap-fill         │
                                       └───────────────────────────────┘
                                                       │
                                            ┌──────────┴──────────┐
                                            ▼                     ▼
                                       output.png         instructions.txt
```

### 1. Character sheet → glyphs

A character sheet PNG is divided into a uniform `cols × rows` grid; every cell becomes a `Glyph` (`src/charsheet.ts`). A synthetic all-white glyph represents "no character typed" — multiplying by it is the identity in the compositor.

The sheet can be generated from any monospace font with `scripts/generate-sheet.ts`. Multi-tone sheets stack the same alphabet at decreasing ink opacities; the optimizer treats each tone as just another glyph, which is what gives the output smooth midtones.

### 2. Four half-cell offset layers

Per §3 of the paper, the output is four overlapping character grids (`src/layers.ts`) with origins at:

| Layer | Origin offset                                      |
| ----- | -------------------------------------------------- |
| 0     | (0, 0)        × (charWidth, charHeight)            |
| 1     | (0.5, 0)      × (charWidth, charHeight)            |
| 2     | (0, 0.5)      × (charWidth, charHeight)            |
| 3     | (0.5, 0.5)    × (charWidth, charHeight)            |

Glyphs compose into the canvas via **multiplicative blending** — an all-white canvas (1.0) is the identity, and each glyph darkens pixels in proportion to its ink (lower value = more ink). The paper describes this as "the approximation of multiplicative compositing"; real ink-on-paper is subtractive and clamped at a non-pure-black, so simulation and physical result will diverge in the deepest shadows.

### 3. Auto-alignment (Optimized Cropping)

Per §3.4, before optimizing, `autoAlign` (`src/alignment.ts`) tries all 64 crop/scale combinations:

```
x      = a · charWidth           a ∈ {0, 0.25, 0.5, 0.75}
y      = b · charHeight          b ∈ {0, 0.25, 0.5, 0.75}
scale  = (c + n) / n             c ∈ {0, 0.25, 0.5, 0.75},  n = chars per row at scale 1
```

For each trial it runs a fast greedy sweep (plain AMSE — SSIM per-candidate is prohibitively expensive across 64 trials) and scores the resulting composite once with the paper's metric `SSIM × 4 + PSNR × 1`. The crop with the highest score seeds the SA passes. The paper notes that alignment "is one of the dominant factors in the quality of the result" at small image sizes.

### 4. Loss functions

Per §3.3 / §5.1, implemented in `src/loss.ts`:

- **MSE** — baseline; tone-faithful but no sharpening.
- **AMSE** — asymmetric MSE, the paper's main contribution:

  ```
  AMSE = (1/n) Σ ((yᵢ − xᵢ) · kᵢ)²
  kᵢ = 1 + a   when (yᵢ − xᵢ) > 0  (positive error → too little ink)
       1       otherwise
  ```

  Penalizing **positive error less than negative error** discourages over-inking — erroneously placed ink can't be removed, but missing ink can be filled by a later overlapping character. The paper notes the application of asymmetric loss to image stylization is, to their knowledge, novel.

- **(1 − SSIM) · AMSE** — combined loss; mildly sharpens edges and increases contrast. The paper recommends this blend "especially when the typed image is small." Uses an 11×11 Gaussian window (σ = 1.5).

### 5. Simulated annealing

Per Algorithm 1 in the paper, `optimize` (`src/optimizer.ts`) shuffles the positions in `{layer, row, col}` and visits them one at a time. For each cell:

1. Compute the constant contribution of all **other** cells to the local region once (`compositeRegionExcluding`).
2. For each candidate glyph (shuffled), blend it into a scratch buffer over that precomputed base and evaluate the local loss.
3. Accept the first candidate that satisfies the Metropolis rule: any improvement, or `exp(Δ / T) > rand()` for a regression.

Temperature schedule matches the paper's empirically chosen values:

- `initTemp = 1e-2`
- `coolingStep = 1e-4` per cell visit
- `reheat = 1e-1` (when T reaches 0, reset to `reheat · initTemp`, and update `initTemp` to the new value)

Two passes (paper §5.4 — distributing ink across passes via the asymmetry knob):

| Pass | Asymmetry `a` | Purpose                                                                |
| ---- | ------------- | ---------------------------------------------------------------------- |
| 1    | 1.5           | Aggressive over-inking penalty; characters that match shape but leave gaps are preferred over characters that match tone but mis-shape |
| 2    | 0.1           | Relaxed; lets later passes fill in the gaps                            |

### 6. Output

`src/output.ts` writes two artifacts:

- **`output.png`** — the rendered four-layer composite (the "simulated typed result" of the paper).
- **`instructions.txt`** — ordered typing steps, in the spirit of the paper's "typewriter mystery games" reference [17]. One line per non-empty cell, sorted by layer → row → col:
  `Layer N  Row R  Col C  [label] (variant)`.

  Following the paper's §5.7.2 suggestion ("the typist could first type all 'hard' characters, then fill in the 'soft' characters"), the strike-force tier is reflected in the glyph label suffix (e.g. `[hard]`, `[med]`, `[soft]`) emitted by the sheet generator, so instructions can be grouped by variant in post-processing.

---

## Install & run

Requires Node.js with ESM support (the package is `"type": "module"`).

```sh
npm install
```

### Run the pipeline

```sh
npx tsx src/main.ts \
  --target path/to/photo.jpg \
  --sheet char-sheet.png \
  --sheet-cols 10 \
  --sheet-rows 29
```

#### CLI options

| Flag                         | Default            | Notes                                          |
| ---------------------------- | ------------------ | ---------------------------------------------- |
| `--target <path>`            | *(required)*       | Input photo (JPEG/PNG/TIFF)                    |
| `--sheet <path>`             | *(required)*       | Character sheet image                          |
| `--sheet-cols <n>`           | *(required)*       | Columns in the sheet grid                      |
| `--sheet-rows <n>`           | *(required)*       | Rows in the sheet grid                         |
| `--output-image <path>`      | `output.png`       | Rendered preview output                        |
| `--output-instructions <path>` | `instructions.txt` | Typing steps                                  |
| `--max-cycles <n>`           | `30`               | SA cycles per pass                             |
| `--asymmetry <n>`            | `1.5`              | AMSE asymmetry for pass 1                      |
| `--loss-mode <mode>`         | `amse+ssim`        | One of `mse`, `amse`, `amse+ssim`              |
| `--seed <n>`                 | *(time-based)*     | RNG seed for reproducibility                   |
| `--export-dir <path>`        | *(off)*            | Write a PNG after every SA cycle               |
| `--no-render`                | *(off)*            | Skip writing the output image                  |
| `--verbose`                  | *(off)*            | Per-cycle loss to stdout                       |

### Generate a character sheet

A printable-ASCII sheet from a system font:

```sh
npx tsx scripts/generate-sheet.ts \
  --font /System/Library/Fonts/Menlo.ttc \
  --family Menlo \
  --size 24 \
  --cols 10 \
  --tones 3 \
  --output char-sheet.png \
  --labels char-sheet-labels.json
```

`--tones N` stacks the alphabet `N` times at decreasing ink opacities (default `1.0, 0.6, 0.2`). Pass `cols × (baseRows · tones)` to the main CLI as `--sheet-cols` / `--sheet-rows`.

---

## Repository layout

```
src/
  main.ts          # CLI entry point and pipeline orchestration
  charsheet.ts     # Sheet → glyph extraction; empty glyph
  layers.ts        # Four-layer grid, multiplicative compositor, region helpers
  alignment.ts     # 64-trial crop search scored by SSIM + PSNR
  loss.ts          # MSE, AMSE, SSIM, combined loss
  optimizer.ts     # Greedy sweep + simulated annealing with reheating
  imageio.ts       # Grayscale load/save, crop+bilinear scale, region extract
  output.ts        # Render composite PNG + serialize typing instructions
  types.ts         # Shared types

scripts/
  generate-sheet.ts  # Render a multi-tone ASCII sheet from a font file

char-sheet.png         # Example sheet (Menlo, 3 tones)
char-sheet-labels.json # Matching label map
frames/                # Example per-cycle export
output-example.png     # Example final render (committed; output.png is gitignored)
```

---

## Citation

```bibtex
@inproceedings{kuehn2021typewriter,
  title     = {Algorithmic Typewriter Art: Can 1000 Words Paint a Picture?},
  author    = {Kuehn, Jules and Mould, David},
  booktitle = {Proceedings of Graphics Interface 2021},
  year      = {2021},
  pages     = {Article 13},
  publisher = {Canadian Information Processing Society},
}
```

---

## Notes and deviations from the paper

- All image math runs on `Float32Array` grayscale in `[0, 1]`, with `0 = black` and `1 = white`. The compositor multiplies, so the empty glyph (all 1s) is the identity.
- The SA inner loop is the hot path; `compositeRegionExcluding` + `blendGlyphOnBase` avoid recompositing the whole neighborhood for every candidate glyph, which is what makes 30+ cycles tractable.
- SSIM is only used (a) once per crop during auto-alignment and (b) inside `amse+ssim` loss during optimization — never per-candidate inside the greedy alignment sweep, where it would dominate runtime.
- The paper's reference implementation is in Python 3 with numpy / OpenCV / scikit-image. This is a from-scratch TypeScript port that uses `@napi-rs/canvas` only for the sheet generator and `sharp` for image I/O; all compositing, SSIM, and SA logic is hand-rolled in plain TS.
- The paper distinguishes "overstrike passes" (each pass adds another full 4-layer stack of characters on top of the previous result) from "tonal passes" (varying strike force inside a single 4-layer stack). This implementation does the tonal variant: the character sheet stacks the alphabet at multiple opacities, and the two SA passes refine the **same** four-layer grid with different asymmetry settings rather than stacking new layers.
- The paper notes timings of ~30 min per pass on Google Colab (2 vCPUs @ 2.3 GHz). This implementation runs in a single Node.js process; speed depends on cell count and glyph-set size.
