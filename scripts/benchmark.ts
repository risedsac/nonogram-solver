// Benchmark: a 10-puzzle mixed set shaped like the contest description
// (2 each ~15-25, 20-30, 40-50 per side; 4 of 60-70 per side), planted
// random grids. Every returned solution is verified against the clues.
//
// Usage: node scripts/benchmark.ts [density] [seedBase] [perPuzzleMs]
import { solvePuzzle, verifySolution } from "../src/solver.ts";
import { blobPuzzle, plantedPuzzle } from "./synthetic.ts";

const densityArg = process.argv[2] ?? "0.5";
const density = Number(densityArg);
const seedBase = Number(process.argv[3] ?? 1000);
const perPuzzleMs = Number(process.argv[4] ?? 20000);

const sizes: [number, number][] = [
  [18, 20],
  [24, 22],
  [26, 28],
  [30, 25],
  [42, 45],
  [48, 44],
  [60, 62],
  [64, 61],
  [67, 65],
  [70, 68],
];

let totalMs = 0;
let allSolved = true;
console.log(
  `density=${densityArg} seedBase=${seedBase} perPuzzleMs=${perPuzzleMs}`,
);
sizes.forEach(([w, h], i) => {
  const { puzzle } =
    densityArg === "blob"
      ? blobPuzzle(w, h, seedBase + i * 7919)
      : plantedPuzzle(w, h, density, seedBase + i * 7919);
  const started = performance.now();
  const result = solvePuzzle(puzzle, { timeLimitMs: perPuzzleMs });
  const wallMs = performance.now() - started;
  totalMs += wallMs;
  const verified = result.solved && verifySolution(puzzle, result.grid);
  if (!verified) allSolved = false;
  console.log(
    `${w}x${h} solved=${result.solved} verified=${verified} ` +
      `known=${result.known}/${result.total} nodes=${result.nodes} ` +
      `probes=${result.probes} lsSteps=${result.localSearchSteps} lines=${result.linesProcessed} ` +
      `time=${wallMs.toFixed(0)}ms${result.timedOut ? " (timed out)" : ""}`,
  );
});
console.log(
  `TOTAL ${totalMs.toFixed(0)}ms for 10 puzzles; all solved+verified: ${allSolved}`,
);
if (!allSolved) process.exitCode = 1;
