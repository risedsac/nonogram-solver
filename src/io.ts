// Flexible puzzle IO.
//
// IMPORTANT: the exact contest file layout / IO contract was not confirmed
// when this was written. This module is the single adaptation point: it
// accepts several likely layouts defensively (see README), but nothing here
// should be read as a claim that any of them matches the contest kit.
// Once the real contract is known, adjust parsePuzzleTexts /
// discoverInputFiles / formatGrid here and in main.ts only; the solver
// core (src/solver.ts) is independent of IO.
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Puzzle } from "./solver.ts";

export interface InstanceInput {
  name: string;
  puzzle: Puzzle;
}

function parseClueLine(line: string): number[] {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed === "-" || trimmed === "0" || trimmed === "[]") {
    return [];
  }
  const withoutPrefix = trimmed.replace(/^[A-Za-z]+\d*\s*[:.)]\s*/, "");
  const numbers = withoutPrefix
    .replace(/[\[\]()]/g, " ")
    .split(/[\s,;]+/)
    .filter((part) => part !== "")
    .map((part) => Number(part));
  if (numbers.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Cannot parse clue line: ${JSON.stringify(line)}`);
  }
  // A lone 0 means "no blocks"; zeros inside a clue are dropped.
  return numbers.filter((n) => n > 0);
}

function validatePuzzle(puzzle: Puzzle, source: string): Puzzle {
  const { width, height, rowClues, colClues } = puzzle;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`${source}: invalid dimensions ${width}x${height}`);
  }
  if (rowClues.length !== height) {
    throw new Error(`${source}: expected ${height} row clues, got ${rowClues.length}`);
  }
  if (colClues.length !== width) {
    throw new Error(`${source}: expected ${width} column clues, got ${colClues.length}`);
  }
  const check = (clues: number[][], limit: number, kind: string): number => {
    let total = 0;
    clues.forEach((clue, i) => {
      const filled = clue.reduce((a, b) => a + b, 0);
      total += filled;
      const needed = filled + Math.max(0, clue.length - 1);
      if (needed > limit) {
        throw new Error(
          `${source}: ${kind} clue ${i} (${clue.join(" ")}) does not fit length ${limit}`,
        );
      }
    });
    return total;
  };
  const rowTotal = check(rowClues, width, "row");
  const colTotal = check(colClues, height, "column");
  if (rowTotal !== colTotal) {
    throw new Error(
      `${source}: row clues total ${rowTotal} filled cells but column clues total ${colTotal}`,
    );
  }
  return puzzle;
}

function puzzleFromJson(value: unknown, source: string): Puzzle {
  if (Array.isArray(value)) {
    // [width, height, rowClues, colClues]
    const [width, height, rowClues, colClues] = value as [
      number,
      number,
      number[][],
      number[][],
    ];
    return validatePuzzle({ width, height, rowClues, colClues }, source);
  }
  const obj = value as Record<string, unknown>;
  const width = Number(obj.width ?? obj.w ?? obj.cols ?? obj.columns_count);
  const height = Number(obj.height ?? obj.h ?? obj.rows_count);
  const rowClues = (obj.rowClues ?? obj.row_clues ?? obj.rows) as number[][];
  const colClues = (obj.colClues ??
    obj.col_clues ??
    obj.columnClues ??
    obj.columns ??
    obj.cols) as number[][];
  if (!Array.isArray(rowClues) || !Array.isArray(colClues)) {
    throw new Error(`${source}: JSON puzzle missing row/column clues`);
  }
  return validatePuzzle(
    {
      width: Number.isFinite(width) ? width : colClues.length,
      height: Number.isFinite(height) ? height : rowClues.length,
      rowClues,
      colClues,
    },
    source,
  );
}

/**
 * Parse one or more puzzles from text. Supported text layout:
 *   <width> <height>
 *   <height row-clue lines, top to bottom>
 *   <width column-clue lines, left to right>
 * Clue lines are integers separated by whitespace/commas; an empty line,
 * "-", "0" or "[]" means no blocks. A count-prefixed variant
 * ("<k> <block1> ... <blockk>" on every clue line) is also detected.
 * JSON objects/arrays are accepted too. Multiple text puzzles may be
 * concatenated in one file.
 */
export function parsePuzzleTexts(text: string, source = "<input>"): Puzzle[] {
  const clean = text.replace(/^\uFEFF/, "");
  const trimmed = clean.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const value: unknown = JSON.parse(trimmed);
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      typeof value[0] === "object" &&
      value[0] !== null &&
      !Array.isArray(value[0])
    ) {
      return value.map((entry, i) => puzzleFromJson(entry, `${source}[${i}]`));
    }
    return [puzzleFromJson(value, source)];
  }

  const rawLines = clean.split(/\r?\n/);
  // Drop comment lines and leading/trailing blank lines; keep internal
  // blank lines because they can encode an empty clue.
  const lines = rawLines.filter((line) => !line.trim().startsWith("#"));
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length === 0) throw new Error(`${source}: empty input`);

  const puzzles: Puzzle[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    // Skip blank separators between concatenated puzzles.
    while (cursor < lines.length && lines[cursor].trim() === "") cursor++;
    if (cursor >= lines.length) break;
    const header = lines[cursor]
      .trim()
      .split(/[\s,;x×]+/)
      .filter(Boolean)
      .map(Number);
    if (header.length < 2 || header.some((n) => !Number.isInteger(n) || n <= 0)) {
      throw new Error(
        `${source}: expected "<width> <height>" header, got ${JSON.stringify(lines[cursor])}`,
      );
    }
    const [width, height] = header;
    cursor++;
    const needed = height + width;
    const clueLines: string[] = [];
    while (cursor < lines.length && clueLines.length < needed) {
      const line = lines[cursor++];
      // Tolerate section headers such as "rows:" / "columns:".
      if (/^[A-Za-z][A-Za-z ]*:?$/.test(line.trim())) continue;
      clueLines.push(line);
    }
    if (clueLines.length < needed) {
      throw new Error(
        `${source}: expected ${needed} clue lines for ${width}x${height}, got ${clueLines.length}`,
      );
    }
    let clues = clueLines.map(parseClueLine);
    // Detect count-prefixed clues: every non-empty line starts with the
    // count of the remaining numbers, and the plain reading is invalid
    // or the prefixed reading is unambiguous.
    const prefixed = clueLines.map((line) => {
      const nums = line
        .trim()
        .replace(/[\[\]()]/g, " ")
        .split(/[\s,;]+/)
        .filter(Boolean)
        .map(Number);
      return nums;
    });
    const looksPrefixed =
      prefixed.every((nums) => nums.length >= 1 && nums[0] === nums.length - 1) &&
      prefixed.some((nums) => nums.length > 1);
    if (looksPrefixed) {
      const prefixedClues = prefixed.map((nums) => nums.slice(1).filter((n) => n > 0));
      try {
        puzzles.push(
          validatePuzzle(
            {
              width,
              height,
              rowClues: prefixedClues.slice(0, height),
              colClues: prefixedClues.slice(height),
            },
            source,
          ),
        );
        continue;
      } catch {
        // Fall through to the plain reading.
      }
    }
    try {
      puzzles.push(
        validatePuzzle(
          {
            width,
            height,
            rowClues: clues.slice(0, height),
            colClues: clues.slice(height),
          },
          source,
        ),
      );
    } catch (error) {
      // Defensive: maybe the header was "<height> <width>".
      try {
        puzzles.push(
          validatePuzzle(
            {
              width: height,
              height: width,
              rowClues: clues.slice(0, width),
              colClues: clues.slice(width),
            },
            source,
          ),
        );
      } catch {
        throw error;
      }
    }
  }
  if (puzzles.length === 0) throw new Error(`${source}: no puzzle found`);
  return puzzles;
}

const INPUT_FILE_PATTERN = /\.(txt|json|in|dat)$/i;
const IGNORED_FILE_PATTERN = /(readme|license|solution|output|answer)/i;

function filesInDirectory(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => INPUT_FILE_PATTERN.test(name) && !IGNORED_FILE_PATTERN.test(name))
    .sort()
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile());
}

/**
 * Locate instance files from explicit paths, environment variables, or
 * common locations relative to the working directory. Returns an empty
 * list when nothing is found (caller may fall back to stdin).
 */
export function discoverInputFiles(
  explicitPaths: string[],
  env: Record<string, string | undefined>,
  cwd: string,
): string[] {
  const expand = (path: string): string[] => {
    if (!existsSync(path)) return [];
    return statSync(path).isDirectory() ? filesInDirectory(path) : [path];
  };
  if (explicitPaths.length > 0) {
    return explicitPaths.flatMap(expand);
  }
  const envValue =
    env.NONOGRAM_INPUT ??
    env.NONOGRAM_INPUT_DIR ??
    env.PUZZLE_FILE ??
    env.PUZZLE_DIR ??
    env.INPUT_FILE ??
    env.INPUT_DIR ??
    env.INPUT;
  if (envValue) {
    return envValue
      .split(process.platform === "win32" ? ";" : ":")
      .filter(Boolean)
      .flatMap(expand);
  }
  const candidates = [
    "puzzle.txt",
    "puzzles.txt",
    "input.txt",
    "instance.txt",
    "puzzles",
    "input",
    "instances",
    "data",
    join("bot", "puzzle.txt"),
    join("bot", "puzzles"),
    "/bot/puzzle.txt",
    "/bot/puzzles",
    "/bot/input",
  ];
  for (const candidate of candidates) {
    const path = candidate.startsWith("/") ? candidate : join(cwd, candidate);
    const found = expand(path);
    if (found.length > 0) return found;
  }
  return [];
}

/** Render a grid as lines of '#'/'.' (unknown cells use `unknownChar`). */
export function formatGrid(
  grid: Int8Array,
  width: number,
  height: number,
  unknownChar = "?",
): string {
  const rows: string[] = [];
  for (let r = 0; r < height; r++) {
    let row = "";
    for (let c = 0; c < width; c++) {
      const v = grid[r * width + c];
      row += v === 1 ? "#" : v === 0 ? "." : unknownChar;
    }
    rows.push(row);
  }
  return rows.join("\n");
}
