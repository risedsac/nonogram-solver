// Nonogram solver entry point.
//
// Contest mode (no arguments, as run by make.fun: `node /bot/main.ts`):
// reads /input/<id>/puzzle.txt for each instance directory (sorted) and
// writes /output/<id>/solution.txt, creating output directories. Locally,
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override those roots (as in the
// kit starter). Grids contain only '#' and '.' (undecided cells become
// '.'), solving is budgeted by deterministic work caps — never the wall
// clock — and a best-effort answer is written for every instance with
// exit code 0 even when a puzzle is not fully solved.
//
// CLI mode (arguments given): reads puzzle files/dirs or stdin and writes
// grids to stdout or --out=<dir>; see --help.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { discoverInputFiles, formatGrid, parsePuzzleTexts } from "./src/io.ts";
import { solvePuzzle, verifySolution, type Puzzle } from "./src/solver.ts";

interface CliOptions {
  paths: string[];
  outDir: string | null;
  totalTimeMs: number;
  unknownChar: string;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    paths: [],
    outDir: null,
    totalTimeMs: Number(
      process.env.NONOGRAM_TIME_MS ?? process.env.TIME_LIMIT_MS ?? 55000,
    ),
    unknownChar: process.env.NONOGRAM_UNKNOWN ?? "?",
  };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node main.ts [puzzle-file-or-dir ...] [--out=<dir>]",
          "                    [--time-ms=<total budget>] [--unknown=<char>]",
          "",
          "Input: files/dirs from arguments, $NONOGRAM_INPUT, puzzle.txt,",
          "puzzles/, input/, or stdin. Format: '<width> <height>' then row",
          "clues then column clues, one clue per line (see README.md).",
          "Output: '#' filled, '.' empty grids on stdout (blank-line",
          "separated), or <name>.solution.txt files with --out.",
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg.startsWith("--out=")) {
      options.outDir = arg.slice("--out=".length);
    } else if (arg.startsWith("--output=")) {
      options.outDir = arg.slice("--output=".length);
    } else if (arg.startsWith("--time-ms=")) {
      options.totalTimeMs = Number(arg.slice("--time-ms=".length));
    } else if (arg.startsWith("--unknown=")) {
      options.unknownChar = arg.slice("--unknown=".length) || "?";
    } else {
      options.paths.push(arg);
    }
  }
  if (!Number.isFinite(options.totalTimeMs) || options.totalTimeMs <= 0) {
    options.totalTimeMs = 55000;
  }
  return options;
}

interface NamedPuzzle {
  name: string;
  puzzle: Puzzle;
}

function loadPuzzles(options: CliOptions): NamedPuzzle[] {
  const files = discoverInputFiles(options.paths, process.env, process.cwd());
  const named: NamedPuzzle[] = [];
  if (files.length === 0) {
    if (process.stdin.isTTY) {
      throw new Error(
        "No puzzle input found (looked for arguments, $NONOGRAM_INPUT, " +
          "puzzle.txt, puzzles/, input/); pipe a puzzle on stdin or pass a path.",
      );
    }
    const text = readFileSync(0, "utf8");
    parsePuzzleTexts(text, "<stdin>").forEach((puzzle, i) => {
      named.push({ name: `puzzle-${i + 1}`, puzzle });
    });
    return named;
  }
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const puzzles = parsePuzzleTexts(text, file);
    puzzles.forEach((puzzle, i) => {
      const base = basename(file, extname(file));
      named.push({
        name: puzzles.length > 1 ? `${base}-${i + 1}` : base,
        puzzle,
      });
    });
  }
  return named;
}

/**
 * Deterministic per-instance work budget, scaled by grid area. Sized so
 * the whole 10-instance set finishes well inside the 60 s wall on 1 CPU
 * (practice set: see README), leaving headroom for a harder draw and a
 * slower sandbox. Work caps only — no clock reads in this path.
 */
function contestBudget(puzzle: Puzzle): {
  maxNodes: number;
  maxLinesProcessed: number;
  maxLocalSearchSteps: number;
} {
  const area = puzzle.width * puzzle.height;
  return {
    maxNodes: 4000,
    maxLinesProcessed: Math.max(16000, area * 5),
    maxLocalSearchSteps: Math.max(6000, area * 2),
  };
}

function emptyGridText(width: number, height: number): string {
  return Array.from({ length: height }, () => ".".repeat(width)).join("\n");
}

function contestMain(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  let ids: string[] = [];
  try {
    ids = readdirSync(inputDir)
      .sort()
      .filter((id) => {
        try {
          return statSync(join(inputDir, id)).isDirectory();
        } catch {
          return false;
        }
      });
  } catch (error) {
    console.error(
      `error: cannot list input dir ${inputDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return; // exit 0: nothing answerable, but never crash the run
  }
  for (const id of ids) {
    let text: string | null = null;
    try {
      text = readFileSync(join(inputDir, id, "puzzle.txt"), "utf8");
      const [puzzle] = parsePuzzleTexts(text, `${id}/puzzle.txt`);
      const result = solvePuzzle(puzzle, contestBudget(puzzle));
      const verified = result.solved && verifySolution(puzzle, result.grid);
      console.error(
        `${id} ${puzzle.width}x${puzzle.height} solved=${result.solved} ` +
          `verified=${verified} known=${result.known}/${result.total} ` +
          `nodes=${result.nodes} lines=${result.linesProcessed} ` +
          `localSteps=${result.localSearchSteps}`,
      );
      mkdirSync(join(outputDir, id), { recursive: true });
      writeFileSync(
        join(outputDir, id, "solution.txt"),
        formatGrid(result.grid, puzzle.width, puzzle.height, ".") + "\n",
      );
    } catch (error) {
      // Per-instance failure must not prevent other answers: fall back to
      // an all-empty grid of the declared size when we can read it.
      console.error(
        `${id} error: ${error instanceof Error ? error.message : String(error)}`,
      );
      try {
        const header = (text ?? "").trim().split(/\s+/).map(Number);
        const [width, height] = header;
        if (Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0) {
          mkdirSync(join(outputDir, id), { recursive: true });
          writeFileSync(
            join(outputDir, id, "solution.txt"),
            emptyGridText(width, height) + "\n",
          );
        }
      } catch {
        // Nothing more we can do for this instance.
      }
    }
  }
}

function main(): void {
  const started = performance.now();
  const options = parseArgs(process.argv.slice(2));
  const puzzles = loadPuzzles(options);
  const globalDeadline = started + options.totalTimeMs;
  // Reserve a little time for output writing.
  const solveDeadline = globalDeadline - 250;

  const weights = puzzles.map(({ puzzle }) => puzzle.width * puzzle.height);
  let remainingWeight = weights.reduce((a, b) => a + b, 0);
  const outputs: string[] = [];

  puzzles.forEach(({ name, puzzle }, index) => {
    const now = performance.now();
    const remainingMs = Math.max(0, solveDeadline - now);
    // Area-proportional share of the remaining budget; unused time rolls
    // over to later puzzles.
    const share =
      remainingWeight > 0
        ? (remainingMs * weights[index]) / remainingWeight
        : remainingMs;
    remainingWeight -= weights[index];
    const deadline = now + Math.max(50, share);
    const result = solvePuzzle(puzzle, { deadlineMs: deadline });
    const verified = result.solved && verifySolution(puzzle, result.grid);
    console.error(
      `[${index + 1}/${puzzles.length}] ${name} ${puzzle.width}x${puzzle.height} ` +
        `solved=${result.solved} verified=${verified} ` +
        `known=${result.known}/${result.total} nodes=${result.nodes} ` +
        `probes=${result.probes} time=${result.elapsedMs.toFixed(0)}ms` +
        (result.timedOut ? " (timed out, best effort)" : ""),
    );
    outputs.push(
      formatGrid(result.grid, puzzle.width, puzzle.height, options.unknownChar),
    );
    if (options.outDir !== null) {
      mkdirSync(options.outDir, { recursive: true });
      writeFileSync(join(options.outDir, `${name}.solution.txt`), outputs[index] + "\n");
    }
  });

  if (options.outDir === null) {
    process.stdout.write(outputs.join("\n\n") + "\n");
  }
}

try {
  if (process.argv.length <= 2) {
    contestMain(); // never throws per-instance; exit code stays 0
  } else {
    main();
  }
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
