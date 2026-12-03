// Nonogram solver entry point: `node main.ts [paths...] [options]`.
//
// Reads puzzles from explicit file/directory paths, environment variables,
// common locations (puzzle.txt, puzzles/, input/, ...), or stdin. Writes
// solution grids ('#' filled, '.' empty, '?' unknown fallback) to stdout,
// separated by blank lines, or to files with --out=<dir>. Progress logs go
// to stderr so stdout stays machine-readable.
//
// The exact contest IO contract was not confirmed when this was written;
// see README.md and src/io.ts for the supported layouts and the single
// adaptation point.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  main();
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
