// Single-CPU example: taskset -c 0 node scripts/contest-suite.ts [group]
import { createHash } from "node:crypto";
import { solveContestBatch } from "../src/contest.ts";
import { formatGrid } from "../src/io.ts";
import { verifySolution } from "../src/solver.ts";
import { plantedPuzzle } from "./synthetic.ts";

const mixed = [
  [18, 20], [24, 22], [26, 28], [30, 25], [42, 45],
  [48, 44], [60, 62], [64, 61], [67, 65], [70, 68],
];
const allLarge = [
  [60, 62], [62, 63], [63, 65], [64, 61], [65, 66],
  [67, 65], [68, 67], [68, 70], [70, 68], [70, 70],
];
const groups = [
  {
    name: "round1", sizes: mixed, cases: [
      [0.50, 1000, 2026], [0.51, 1000, 2718, 73021],
      [0.53, 1000, 31415, 104729], [0.55, 1000, 6767, 196613],
    ],
  },
  {
    name: "near-half", sizes: mixed, cases: [0.49, 0.495, 0.50, 0.505, 0.51]
      .map(density => [density, 12007, 24317, 35839, 46271, 59417, 68399]),
  },
  {
    name: "large", sizes: allLarge, cases: [
      [0.49, 79031, 81013], [0.50, 82301, 86509], [0.51, 88729, 91009],
    ],
  },
  {
    name: "stress", sizes: allLarge, cases: [
      [0.46, 92051], [0.47, 93139, 97039], [0.48, 98009],
    ],
  },
];

const selected = groups.filter(({ name }) => process.argv.length === 2 || process.argv.includes(name, 2));
if (selected.length === 0) throw new Error("Select round1, near-half, large, or stress");
for (const { name, sizes, cases } of selected) {
  let solved = 0;
  let solvedLarge = 0;
  let count = 0;
  let countLarge = 0;
  let worst = 0;
  for (const [density, ...seeds] of cases) {
    for (const seed of seeds) {
      const puzzles = sizes.map(([width, height], i) =>
        plantedPuzzle(width, height, density, seed + i * 7919).puzzle);
      const started = performance.now();
      const results = solveContestBatch(puzzles);
      const elapsed = performance.now() - started;
      const hash = createHash("sha256");
      const unfinished: number[] = [];
      for (const [i, result] of results.entries()) {
        const puzzle = puzzles[i];
        const large = Math.min(puzzle.width, puzzle.height) >= 60;
        const grid = formatGrid(result.grid, puzzle.width, puzzle.height, ".") + "\n";
        hash.update(grid);
        if (result.error) throw new Error(result.error);
        const complete = verifySolution(puzzle, Int8Array.from(grid.replaceAll("\n", ""), c => Number(c === "#")));
        if (result.solved && !complete) throw new Error(`Invalid solution at ${name}/${density}/${seed}/${i}`);
        if (!complete) unfinished.push(i);
        solved += Number(complete);
        solvedLarge += Number(complete && large);
        countLarge += Number(large);
      }
      count += puzzles.length;
      worst = Math.max(worst, elapsed);
      console.log(`${name} d=${density} seed=${seed} ms=${elapsed.toFixed(0)} ` +
        `solved=${puzzles.length - unfinished.length}/${puzzles.length} ` +
        `unfinished=${unfinished.join(",") || "-"} sha256=${hash.digest("hex")}`);
    }
  }
  console.log(`${name} TOTAL solved=${solved}/${count} large=${solvedLarge}/${countLarge} worst=${worst.toFixed(0)}ms`);
}
