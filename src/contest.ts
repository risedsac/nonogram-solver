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

interface Pass extends Omit<LearningOptions,
  "maxLineWork" | "maxClauseWork" | "maxSweeps" | "maxDecisions" | "preferredGrid"> {
  lines: [small: number, medium: number, large: number];
  sweeps: number;
  decisions: number;
  useGuide?: boolean;
}

const PASSES: Pass[] = [
  { lines: [6500, 12000, 16000], sweeps: 250, decisions: 1900, sweepPeriod: 12 },
  { lines: [12000, 25000, 41000], sweeps: 330, decisions: 2700, sweepPeriod: 8 },
  { lines: [22000, 45000, 66000], sweeps: 400, decisions: 3400, sweepPeriod: 4, columnsFirst: true, reverseOrder: true },
];

const EXTRA_PASSES: Pass[] = [
  { lines: [30000, 58000, 84000], sweeps: 450, decisions: 4200, sweepPeriod: 16, columnsFirst: true },
  { lines: [36000, 68000, 98000], sweeps: 500, decisions: 4900, sweepPeriod: 3, reverseOrder: true },
];

const FALLBACK_PASSES: Pass[] = [
  {
    lines: [46000, 100000, 155000], sweeps: 740, decisions: 8100, sweepPeriod: 8,
    useGuide: true, columnsFirst: true, activityWeight: 0.35, restartConflicts: 550,
  },
  {
    lines: [38000, 75000, 112000], sweeps: 410, decisions: 6000, sweepPeriod: 20,
    activityWeight: 0.7, maxOdds: 64,
  },
  {
    lines: [65000, 135000, 245000], sweeps: 590, decisions: 11500, sweepPeriod: 26,
    reverseOrder: true, activityWeight: 0.8,
  },
  {
    lines: [70000, 160000, 260000], sweeps: 820, decisions: 12500, sweepPeriod: 12,
    columnsFirst: true, reverseOrder: true, activityWeight: 0.65, restartConflicts: 160,
  },
  {
    lines: [75000, 170000, 280000], sweeps: 800, decisions: 12500, sweepPeriod: 14,
    columnsFirst: true, activityWeight: 0.55, maxOdds: 52, restartConflicts: 250, minimizeLearned: 8,
  },
  {
    lines: [115000, 270000, 540000], sweeps: 1120, decisions: 22000, sweepPeriod: 20,
    activityWeight: 0.7, minimizeLearned: 16,
  },
  {
    lines: [125000, 280000, 530000], sweeps: 1230, decisions: 22000, sweepPeriod: 16,
    useGuide: true, guideStrength: 7, activityWeight: 0.55, restartConflicts: 400,
  },
];

interface WorkBudget {
  lineWork: number;
  clauseWork: number;
  sweeps: number;
  decisions: number;
}

/** Initial passes give each puzzle a chance. Fallbacks share a batch budget. */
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

  const attempt = (entry: Entry, pass: Pass, budget?: WorkBudget): void => {
    const { puzzle, result } = entry;
    const { width, height } = puzzle;
    const side = Math.max(width, height);
    const tier = side >= 60 ? 2 : side >= 40 ? 1 : 0;
    const { lines, sweeps, decisions, useGuide, ...strategy } = pass;
    const maxLineWork = Math.min(lines[tier], budget?.lineWork ?? Infinity);
    const options: LearningOptions = {
      ...strategy,
      maxLineWork,
      maxClauseWork: Math.min(maxLineWork * (budget ? 38 : 24), budget?.clauseWork ?? Infinity),
      maxSweeps: side <= 128 ? Math.min(sweeps, budget?.sweeps ?? Infinity) : 0,
      maxDecisions: Math.min(decisions, budget?.decisions ?? Infinity),
      preferredGrid: useGuide ? result.grid : undefined,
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
      if (budget) {
        budget.lineWork -= found.lineWork;
        budget.clauseWork -= found.clauseWork;
        budget.sweeps -= found.sweeps;
        budget.decisions -= found.decisions;
      }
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

  const closestFirst = (): Entry[] => entries
    .filter(entry => !entry.finished)
    .sort((a, b) => {
      const left = a.result;
      const right = b.result;
      return right.known * left.grid.length - left.known * right.grid.length ||
        left.grid.length - right.grid.length;
    });

  for (const pass of PASSES) {
    for (const entry of entries) if (!entry.finished) attempt(entry, pass);
  }
  EXTRA_PASSES.forEach((pass, index) => {
    for (const entry of closestFirst().slice(0, 3 - index)) attempt(entry, pass);
  });
  // Ten grids near the upper size limit cost more per sweep and line check.
  // Reserve more time for their initial passes by reducing fallback work.
  const cells = entries.reduce((total, entry) => total + entry.result.grid.length, 0);
  const scale = Math.max(0.5, 1 - Math.max(0, cells - 44_000) / 14_000);
  const fallback: WorkBudget = {
    lineWork: Math.floor(2_000_000 * scale),
    clauseWork: Math.floor(76_000_000 * scale),
    sweeps: Math.floor(9_200 * scale),
    decisions: Math.floor(100_000 * scale),
  };
  for (const pass of FALLBACK_PASSES) {
    for (const entry of closestFirst()) {
      if (fallback.lineWork <= 0 || fallback.clauseWork <= 0 || fallback.decisions <= 0) break;
      attempt(entry, pass, fallback);
    }
  }
  return entries.map(entry => entry.result);
}
