# Conway's System of Life

A hyper-optimized browser simulator for Conway's Game of Life and all 262,144 combinations of birth and survival rules. Draw while the board runs, explore rules or starting boards in Multiverse, or use Map mode for larget scale, even supporting building a grid of OTCA metapixels.

## Pattern credits

Brice Due designed the [OTCA metapixel](https://conwaylife.com/wiki/OTCA_metapixel) in 2006. The base tiles reference Dave Greene's [Golly metafier](https://github.com/AlephAlpha/golly/blob/master/Scripts/Python/metafier.py). The RLE headers and pattern modules retain individual source references.

Project inspired by a idol of mine, [carykh](https://www.youtube.com/@carykh), 's video on youtube: "[The Conway Multiverse](https://www.youtube.com/watch?v=QK_KZv-YyOc)"

## Run locally

Use a POSIX shell, Node.js with npm, Clang with the wasm32 target, wasm-ld, and GNU coreutils. Development and testing used Linux and Node.js 24.

```sh
npm ci
npm run build
```

Open `index.html` directly for CPU playback. For WebGPU, serve the build on localhost and open it in a browser with WebGPU enabled. One option, with Python 3 installed, is to run the following in the project directory.

```sh
python3 -m http.server 8080 --bind 127.0.0.1
```

Visit [the local simulator](http://127.0.0.1:8080/index.html). Select WebGPU and step once. Check the engine readout for fallback messages. Some browsers expose WebGPU without providing a usable adapter.

Only the generated `index.html` is needed for static hosting. The build embeds the scripts, pattern data, and compiled WebAssembly. Rebuild after editing any source file. Changes made directly to `index.html` or `sweep.js` are overwritten.

## Where to make a change

| Task | Start here |
| --- | --- |
| Change layout, labels, or colors | `template.html` contains the markup, stylesheet, and script order. |
| Add a pattern | Follow an entry in `patterns.js` or `guns.js`. Use O for live cells and . for empty cells. Set the minimum side large enough to avoid unintended wraparound. `library.js` centers it. |
| Change playback, drawing, seeds, or Multiverse | `app.js` owns the regular board. Look for `advance`, `paint`, `encode`, `loadCode`, and `runSweep`. |
| Check a rule against a reference | `engine.js` implements the JavaScript stepper, classification, and packed playback interface. |
| Work on the CPU | `sweep.c` contains the WebAssembly SIMD kernels. `large.js` coordinates workers and HashLife. |
| Change map controls or navigation | `focus.js` moves controls into the map dialog and manages worker sessions. `navigation.js` handles pan and zoom. |
| Change huge boards or OTCA | `meta.js` builds tiles and runs the worker and strip exchange. `period.js` finds repeated tiles. `raster.js` draws the CPU viewport. |
| Change WebGPU | `backend.js` selects the engine. `gpu.js` contains the compute shader. `gpuRaster.js` draws the map viewport. |

### Invariants worth preserving

- Boards wrap at both edges. Birth counts occupy bits 0 through 8 and survival counts occupy bits 9 through 17. B3/S23 is `(1 << 3) | (1 << 11) | (1 << 12)`, or 6152.
- Packed rows use `Math.ceil(side / 32)` words. The leftmost cell is bit zero. Mask unused bits in the last word before wrapping a row.
- Worker code is assembled from function source. If a worker starts using a new helper, include it in the worker bundle. A function available on the page may be missing in the worker.
- Discard asynchronous results after an edit, pause, or reset invalidates their revision. Map workers keep recovery checkpoints. A brush stroke on a repeated board expands it so the edit stays local.
- OTCA encodes one rule inside the tiles. The underlying board starts with B3/S23. Changing its cell rules can disrupt the circuitry.
- Multiverse marks a run unresolved when the generation budget expires before classification. This is not proof of perpetual growth.

## Check your changes

```sh
npx playwright install chromium
npm test
npm run test:gpu
```

For a quick check, run `node test-browser.cjs` or `node test-map.cjs`. Use `node test-map.cjs --full` for the maximum board sizes on a machine with ample memory. At 65,536², two packed planes alone occupy 1 GiB.

`test-resident.cjs` checks GPU rendering, editing, and recovery against the CPU. Passing software-adapter tests establishes correctness, not hardware speed. Read the launch flags in `bench-playback.cjs` before running it. It opens Chromium windows and targets Linux with X11 and Vulkan. Compare identical seeds, board sizes, rules, and timing windows. Logical updates include work avoided by skipping unchanged or repeated regions.

The sparse and temporal GPU benchmarks are experiments. They are not loaded by the page. `network.cjs` and `optimize.cjs` explore Boolean circuits offline. The optimizer locates its replacement region using exact source strings in `sweep.c`. Check those markers after reformatting C.
