import { learningSearch, type LearningOptions } from "./learning.ts";
import { LineAutomaton, verifySolution, type Puzzle } from "./solver.ts";

export interface ContestResult {
  grid: Int8Array;
  known: number;
  solved: boolean;
  attempts: number;
  decisions: number;
  lineWork: number;
  sweeps: number;
  error?: string;
}

interface Entry {
  puzzle: Puzzle;
  lines?: LineAutomaton[];
  result: ContestResult;
  finished: boolean;
}

interface Pass {
  lines: [small: number, medium: number, large: number];
  sweeps: number;
  decisions: number;
  period: number;
  columnsFirst?: boolean;
  reverseOrder?: boolean;
}

const PASSES: Pass[] = [
  { lines: [6500, 12000, 16000], sweeps: 250, decisions: 1900, period: 12 },
  { lines: [12000, 25000, 41000], sweeps: 330, decisions: 2700, period: 8 },
  { lines: [22000, 45000, 66000], sweeps: 400, decisions: 3400, period: 4, columnsFirst: true, reverseOrder: true },
];

const EXTRA_PASSES: Pass[] = [
  { lines: [30000, 58000, 84000], sweeps: 450, decisions: 4200, period: 16, columnsFirst: true },
  { lines: [36000, 68000, 98000], sweeps: 500, decisions: 4900, period: 3, reverseOrder: true },
];

/**
 * Give every puzzle a first pass before trying new branch orders on
 * unfinished ones. Spend the final two passes on at most three and two
 * puzzles, respectively, favoring the closest to a complete grid.
 */
export function solveContestBatch(puzzles: readonly Puzzle[]): ContestResult[] {
  const entries: Entry[] = puzzles.map(puzzle => ({
    puzzle,
    finished: false,
    result: {
      grid: new Int8Array(puzzle.width * puzzle.height).fill(-1),
      known: 0,
      solved: false,
      attempts: 0,
      decisions: 0,
      lineWork: 0,
      sweeps: 0,
    },
  }));

  const attempt = (entry: Entry, pass: Pass): void => {
    const { puzzle, result } = entry;
    const { width, height } = puzzle;
    const side = Math.max(width, height);
    const tier = side >= 60 ? 2 : side >= 40 ? 1 : 0;
    const maxLineWork = pass.lines[tier];
    const options: LearningOptions = {
      maxLineWork,
      maxClauseWork: maxLineWork * 24,
      maxSweeps: side <= 128 ? pass.sweeps : 0,
      maxDecisions: pass.decisions,
      sweepPeriod: pass.period,
      columnsFirst: pass.columnsFirst,
      reverseOrder: pass.reverseOrder,
    };
    try {
      entry.lines ??= [
        ...puzzle.rowClues.map(clue => new LineAutomaton(clue, width)),
        ...puzzle.colClues.map(clue => new LineAutomaton(clue, height)),
      ];
      result.attempts++;
      const found = learningSearch(puzzle, entry.lines, options);
      result.decisions += found.decisions;
      result.lineWork += found.lineWork;
      result.sweeps += found.sweeps;
      if (found.solved && !verifySolution(puzzle, found.grid)) {
        throw new Error("search returned a grid that does not match its clues");
      }
      if (found.solved || found.known > result.known) {
        result.grid = found.grid;
        result.known = found.known;
      }
      result.solved = found.solved;
      entry.finished = found.solved || found.inconsistent;
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      entry.finished = true;
    }
  };

  for (const pass of PASSES) {
    for (const entry of entries) if (!entry.finished) attempt(entry, pass);
  }
  EXTRA_PASSES.forEach((pass, index) => {
    const remaining = entries
      .filter(entry => !entry.finished)
      .sort((a, b) => {
        const left = a.result;
        const right = b.result;
        return right.known / right.grid.length - left.known / left.grid.length ||
          left.grid.length - right.grid.length;
      });
    for (const entry of remaining.slice(0, 3 - index)) attempt(entry, pass);
  });
  return entries.map(entry => entry.result);
}
