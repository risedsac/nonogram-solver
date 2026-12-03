import assert from "node:assert/strict";
import { test } from "node:test";
import { LineBeliefs } from "../src/beliefs.ts";
import { solveContestBatch } from "../src/contest.ts";
import { formatGrid, parsePuzzleTexts } from "../src/io.ts";
import {
  LineAutomaton,
  cluesOf,
  solvePuzzle,
  verifySolution,
  type Puzzle,
} from "../src/solver.ts";
import { blobPuzzle, plantedPuzzle, rng } from "../scripts/synthetic.ts";

function clueOfLine(line: number[]): number[] {
  const clue: number[] = [];
  let run = 0;
  for (const v of line) {
    if (v === 1) run++;
    else if (run > 0) {
      clue.push(run);
      run = 0;
    }
  }
  if (run > 0) clue.push(run);
  return clue;
}

function brutePatterns(n: number, clue: number[]): number[][] {
  const patterns: number[][] = [];
  for (let mask = 0; mask < 1 << n; mask++) {
    const pat = Array.from({ length: n }, (_, i) => (mask >> i) & 1);
    if (JSON.stringify(clueOfLine(pat)) === JSON.stringify(clue)) {
      patterns.push(pat);
    }
  }
  return patterns;
}

test("line automaton possible-values match brute force", () => {
  const random = rng(42);
  for (let trial = 0; trial < 200; trial++) {
    const n = 9;
    const planted = Array.from({ length: n }, () => (random() < 0.5 ? 1 : 0));
    const clue = clueOfLine(planted);
    const known = new Int8Array(
      planted.map((v) => (random() < 0.45 ? v : -1)),
    );
    const automaton = new LineAutomaton(clue, n);
    assert.equal(automaton.solve(known), true);
    const patterns = brutePatterns(n, clue).filter((pat) =>
      pat.every((v, i) => known[i] === -1 || known[i] === v),
    );
    assert.ok(patterns.length > 0);
    for (let i = 0; i < n; i++) {
      let mask = 0;
      for (const pat of patterns) mask |= pat[i] === 1 ? 2 : 1;
      assert.equal(automaton.possible[i], mask, `trial ${trial} cell ${i}`);
    }
  }
});

test("line automaton detects contradictions", () => {
  const automaton = new LineAutomaton([3], 5);
  assert.equal(automaton.solve(new Int8Array([1, 0, 1, 0, 1])), false);
  const empty = new LineAutomaton([], 4);
  assert.equal(empty.solve(new Int8Array([-1, -1, -1, -1])), true);
  assert.deepEqual([...empty.possible], [1, 1, 1, 1]);
});

test("line cost and flip deltas match brute force", () => {
  const random = rng(7);
  const bruteCost = (line: Int8Array, clue: number[]): number => {
    let best = Number.POSITIVE_INFINITY;
    for (const pat of brutePatterns(line.length, clue)) {
      let distance = 0;
      for (let i = 0; i < line.length; i++) {
        if (pat[i] !== line[i]) distance++;
      }
      best = Math.min(best, distance);
    }
    return best;
  };
  for (let trial = 0; trial < 120; trial++) {
    const n = 10;
    const planted = Array.from({ length: n }, () => (random() < 0.5 ? 1 : 0));
    const clue = clueOfLine(planted);
    const line = new Int8Array(
      Array.from({ length: n }, () => (random() < 0.5 ? 1 : 0)),
    );
    const deltas = new Int16Array(n);
    const cost = new LineAutomaton(clue, n).costDeltas(line, deltas);
    assert.equal(cost, bruteCost(line, clue));
    for (let i = 0; i < n; i++) {
      const flipped = line.slice();
      flipped[i] = 1 - flipped[i];
      assert.equal(deltas[i], bruteCost(flipped, clue) - cost);
    }
  }
});

test("solves planted puzzles across sizes and densities", () => {
  const cases: [number, number, number, number][] = [
    // width, height, density, seed
    [15, 15, 0.5, 11],
    [20, 18, 0.45, 12],
    [25, 25, 0.55, 13],
    [30, 28, 0.6, 14],
    [45, 42, 0.6, 15],
    [50, 48, 0.65, 16],
    [65, 62, 0.65, 17],
    [70, 68, 0.6, 18],
  ];
  for (const [w, h, density, seed] of cases) {
    const { puzzle } = plantedPuzzle(w, h, density, seed);
    const result = solvePuzzle(puzzle, { timeLimitMs: 10000 });
    assert.equal(result.solved, true, `${w}x${h} d=${density} not solved`);
    assert.equal(verifySolution(puzzle, result.grid), true);
  }
});

test("solves structured blob puzzles at contest sizes", () => {
  for (const [w, h, seed] of [
    [25, 25, 21],
    [45, 45, 22],
    [65, 65, 23],
    [70, 70, 24],
  ] as const) {
    const { puzzle } = blobPuzzle(w, h, seed);
    const result = solvePuzzle(puzzle, { timeLimitMs: 10000 });
    assert.equal(result.solved, true, `${w}x${h} blob not solved`);
    assert.equal(verifySolution(puzzle, result.grid), true);
  }
});

test("timeout returns a best-effort partial grid instead of hanging", () => {
  const { puzzle } = plantedPuzzle(65, 65, 0.5, 999);
  const started = performance.now();
  const result = solvePuzzle(puzzle, { timeLimitMs: 300 });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 3000, `took ${elapsed}ms`);
  assert.equal(result.grid.length, 65 * 65);
  if (result.solved) assert.equal(verifySolution(puzzle, result.grid), true);
});

test("cluesOf and verifySolution agree with the planted grid", () => {
  const { puzzle, solution } = plantedPuzzle(12, 10, 0.5, 5);
  assert.deepEqual(cluesOf(solution, 12, 10), puzzle);
  assert.equal(verifySolution(puzzle, solution), true);
  const broken = solution.slice();
  broken[0] = 1 - broken[0];
  assert.equal(verifySolution(puzzle, broken), false);
});

const samplePuzzle: Puzzle = {
  width: 5,
  height: 4,
  rowClues: [[1, 1], [3], [], [2, 1]],
  colClues: [[2, 1], [1, 1], [2], [1], []],
};

test("parses the documented text layout", () => {
  const text = [
    "5 4",
    "1 1",
    "3",
    "",
    "2 1",
    "2 1",
    "1 1",
    "2",
    "1",
    "0",
  ].join("\n");
  assert.deepEqual(parsePuzzleTexts(text), [samplePuzzle]);
});

test("parses commas, dashes, JSON, and count-prefixed clues", () => {
  const comma = "5,4\n1,1\n3\n-\n2,1\n2,1\n1,1\n2\n1\n-\n";
  assert.deepEqual(parsePuzzleTexts(comma), [samplePuzzle]);

  const json = JSON.stringify(samplePuzzle);
  assert.deepEqual(parsePuzzleTexts(json), [samplePuzzle]);

  const prefixed = [
    "5 4",
    "2 1 1",
    "1 3",
    "0",
    "2 2 1",
    "2 2 1",
    "2 1 1",
    "1 2",
    "1 1",
    "0",
  ].join("\n");
  assert.deepEqual(parsePuzzleTexts(prefixed), [samplePuzzle]);
});

test("parses concatenated puzzles and formats grids", () => {
  const one = "5 4\n1 1\n3\n0\n2 1\n2 1\n1 1\n2\n1\n0\n";
  const puzzles = parsePuzzleTexts(one + "\n" + one);
  assert.equal(puzzles.length, 2);
  const grid = new Int8Array([1, 0, -1, 1]);
  assert.equal(formatGrid(grid, 2, 2), "#.\n?#");
  assert.equal(formatGrid(grid, 2, 2, "."), "#.\n.#");
});

test("rejects malformed input with a clear error", () => {
  assert.throws(() => parsePuzzleTexts(""), /empty input/);
  assert.throws(() => parsePuzzleTexts("5 4\n1\n"), /clue lines/);
  assert.throws(
    () => parsePuzzleTexts("2 2\n5\n0\n0\n0\n"),
    /does not fit|total/,
  );
});

test("bitset propagation crosses automaton word boundaries", () => {
  const clue = [31, 30, 1, 29, 4, 6];
  const planted = clue.flatMap((size) => [...new Array<number>(size).fill(1), 0, 0]);
  const holes = [0, 30, 31, 32, 63, 64, 65, 96, 97];
  const line = Int8Array.from(planted);
  for (const hole of holes) line[hole] = -1;
  const automaton = new LineAutomaton(clue, line.length);
  assert.equal(automaton.solve(line), true);

  const expected = Uint8Array.from(line, v => v < 0 ? 0 : 1 << v);
  for (let mask = 0; mask < 1 << holes.length; mask++) {
    const candidate = planted.slice();
    holes.forEach((hole, i) => { candidate[hole] = (mask >> i) & 1; });
    if (JSON.stringify(clueOfLine(candidate)) !== JSON.stringify(clue)) continue;
    for (const hole of holes) expected[hole] |= 1 << candidate[hole];
  }
  assert.deepEqual(automaton.possible, expected);

  const impossible = new Int8Array(line.length).fill(0);
  impossible.fill(1, line.length - 6);
  automaton.explainContradiction(impossible, new Uint8Array(line.length));
  assert.equal(automaton.solve(impossible), false);
  assert.equal(automaton.solve(line), true);
  assert.deepEqual(automaton.possible, expected);
});

test("two-word line propagation agrees with enumeration across the word boundary", () => {
  const clue = [29, 5, 26];
  const complete = clue.flatMap(size => [...new Array<number>(size).fill(1), 0, 0]);
  const holes = [0, 28, 29, 30, 31, 32, 33, 35, 36, 65];
  const partial = Int8Array.from(complete);
  for (const hole of holes) partial[hole] = -1;
  const line = new LineAutomaton(clue, complete.length);
  const expected = Uint8Array.from(partial, value => value < 0 ? 0 : 1 << value);
  for (let bits = 0; bits < 1 << holes.length; bits++) {
    const candidate = complete.slice();
    holes.forEach((hole, i) => { candidate[hole] = (bits >> i) & 1; });
    const matches = JSON.stringify(clueOfLine(candidate)) === JSON.stringify(clue);
    assert.equal(line.matches(Int8Array.from(candidate)), matches);
    if (matches) for (const hole of holes) expected[hole] |= 1 << candidate[hole];
  }
  assert.equal(line.solve(partial), true);
  assert.deepEqual(line.possible, expected);
});

test("a line explanation keeps enough assignments to refute the opposite value", () => {
  const automaton = new LineAutomaton([3], 6);
  const line = new Int8Array([1, -1, 0, -1, -1, 1]);
  const retained = new Uint8Array(line.length);

  // Here the final filled cell is redundant because the first cell is filled.
  automaton.explainContradiction(line, retained, 2);
  const explanation = Int8Array.from(line, (value, i) => retained[i] ? value : -1);
  assert.deepEqual([...explanation], [1, -1, 0, -1, -1, -1]);
  assert.equal(automaton.solve(explanation), false);
  explanation[0] = -1;
  assert.equal(automaton.solve(explanation), true);
});

test("weighted line marginals agree with enumerated placements", () => {
  const random = rng(16);
  for (let trial = 0; trial < 45; trial++) {
    const n = 8;
    const planted = Array.from({ length: n }, () => Number(random() < 0.5));
    const clue = clueOfLine(planted);
    const known = Int8Array.from(planted, v => random() < 0.4 ? v : -1);
    const odds = Float64Array.from(planted, () => 0.2 + random() * 4);
    const actual = new Float64Array(n);
    new LineBeliefs(clue, n).marginals(known, odds, actual);
    const expected = new Float64Array(n);
    let total = 0;
    for (const pattern of brutePatterns(n, clue)) {
      if (!pattern.every((v, i) => known[i] < 0 || known[i] === v)) continue;
      let weight = 1;
      for (let i = 0; i < n; i++) if (known[i] < 0 && pattern[i] === 1) weight *= odds[i];
      for (let i = 0; i < n; i++) if (pattern[i] === 1) expected[i] += weight;
      total += weight;
    }
    for (let i = 0; i < n; i++) assert.ok(Math.abs(actual[i] - expected[i] / total) < 1e-9);
  }
});

test("contest work budgets solve and repeat a large planted puzzle", () => {
  const { puzzle } = plantedPuzzle(64, 61, 0.51, 1000 + 7 * 7919);
  const [first] = solveContestBatch([puzzle]);
  const [second] = solveContestBatch([puzzle]);
  assert.equal(first.solved, true);
  assert.equal(verifySolution(puzzle, first.grid), true);
  assert.ok(first.decisions > 0 && first.sweeps > 0);
  assert.deepEqual(second, first);
});

test("contest fallbacks solve a missed puzzle deterministically", () => {
  const { puzzle } = plantedPuzzle(60, 62, 0.50, 1000 + 6 * 7919);
  const [first] = solveContestBatch([puzzle]);
  const [second] = solveContestBatch([puzzle]);
  assert.ok(first.attempts > 5);
  assert.equal(first.solved, true);
  assert.equal(verifySolution(puzzle, first.grid), true);
  assert.deepEqual(second, first);
});
