// Benchmark: a 10-puzzle mixed set shaped like the contest description
// (2 each ~15-25, 20-30, 40-50 per side; 4 of 60-70 per side), planted
// random grids. Every returned solution is verified against the clues.
//
// Usage: node scripts/benchmark.ts [density] [seedBase] [contest|perPuzzleMs]
import { solveContestBatch } from "../src/contest.ts";
import { solvePuzzle, verifySolution } from "../src/solver.ts";
import { blobPuzzle, plantedPuzzle } from "./synthetic.ts";

const densityArg = process.argv[2] ?? "0.5";
const density = Number(densityArg);
const seedBase = Number(process.argv[3] ?? 1000);
const budget = process.argv[4] ?? "20000";
const perPuzzleMs = Number(budget);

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

const puzzles = sizes.map(([width, height], i) => {
  const seed = seedBase + i * 7919;
  return densityArg === "blob"
    ? blobPuzzle(width, height, seed).puzzle
    : plantedPuzzle(width, height, density, seed).puzzle;
});

console.log(`density=${densityArg} seedBase=${seedBase} budget=${budget}`);
let solved = 0;
let large = 0;
const started = performance.now();
const contest = budget === "contest" ? solveContestBatch(puzzles) : null;
puzzles.forEach((puzzle, i) => {
  const before = performance.now();
  const result = contest?.[i] ?? solvePuzzle(puzzle, { timeLimitMs: perPuzzleMs });
  const verified = result.solved && verifySolution(puzzle, result.grid);
  if (verified) {
    solved++;
    if (Math.min(puzzle.width, puzzle.height) >= 60) large++;
  }
  const work = "attempts" in result
    ? `attempts=${result.attempts} decisions=${result.decisions} lineWork=${result.lineWork} sweeps=${result.sweeps}`
    : `nodes=${result.nodes} probes=${result.probes} lsSteps=${result.localSearchSteps} ` +
      `lines=${result.linesProcessed} time=${(performance.now() - before).toFixed(0)}ms`;
  console.log(
    `${puzzle.width}x${puzzle.height} verified=${verified} ` +
    `known=${result.known}/${result.grid.length} ${work}`,
  );
});
const elapsed = performance.now() - started;
console.log(`TOTAL ${elapsed.toFixed(0)}ms solved=${solved}/10 large=${large}/4`);
if (solved < puzzles.length) process.exitCode = 1;
