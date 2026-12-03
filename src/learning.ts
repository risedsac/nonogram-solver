import { GridBeliefs } from "./beliefs.ts";
import type { LineAutomaton, Puzzle } from "./solver.ts";

interface LearnedClause {
  literals: number[];
  watched: [number, number];
}

export interface LearningOptions {
  maxLineWork: number;
  maxClauseWork: number;
  maxSweeps: number;
  maxDecisions: number;
  sweepPeriod: number;
  columnsFirst?: boolean;
  reverseOrder?: boolean;
}

export interface LearningResult {
  grid: Int8Array;
  known: number;
  solved: boolean;
  inconsistent: boolean;
  decisions: number;
  lineWork: number;
  sweeps: number;
  clauseWork: number;
}

const UNKNOWN = -1;
const NO_CONFLICT = -1;
const BUDGET_SPENT = -2;

// A literal is 2 * cell + value. Reasons identify a line or, after all
// line IDs, a learned clause. The trail keeps implications in causal order.
export function learningSearch(
  puzzle: Puzzle, lines: LineAutomaton[], options: LearningOptions,
): LearningResult {
  const { width, height } = puzzle;
  const total = width * height;
  const grid = new Int8Array(total).fill(UNKNOWN);
  let best = grid.slice();
  let bestKnown = 0;
  const trail: number[] = [];
  const depthStarts: number[] = [];
  const level = new Int32Array(total);
  const reason = new Int32Array(total);
  const order = new Int32Array(total);
  const row = Int32Array.from(grid, (_, i) => Math.floor(i / width));
  const col = Int32Array.from(grid, (_, i) => height + i % width);
  const indices = lines.map((line, i) =>
    Int32Array.from({ length: line.length }, (_, j) =>
      i < height ? i * width + j : j * width + i - height),
  );
  const scratch = new Int8Array(Math.max(width, height));
  const retained = new Uint8Array(scratch.length);
  const premises = new Int32Array(total);
  const activity = new Float64Array(total);
  const seen = new Int32Array(total);
  const queue: number[] = [];
  const queued = new Uint8Array(lines.length);
  const clauses: LearnedClause[] = [];
  const watchers = Array.from({ length: total * 2 }, (): number[] => []);
  const beliefs = new GridBeliefs(puzzle.rowClues, puzzle.colClues, width, height);
  let watchHead = 0;
  let decisions = 0;
  let lineWork = 0;
  let clauseWork = 0;
  let sweeps = 0;
  let conflictNumber = 0;
  let bump = 1;
  let inconsistent = false;

  const enqueue = (id: number): void => {
    if (queued[id]) return;
    queued[id] = 1;
    queue.push(id);
  };

  const assign = (cell: number, value: number, because: number): void => {
    grid[cell] = value;
    level[cell] = depthStarts.length;
    reason[cell] = because;
    order[cell] = trail.length;
    trail.push(cell);
    // Adding a value already forced by a line leaves that line closed.
    if (row[cell] !== because) enqueue(row[cell]);
    if (col[cell] !== because) enqueue(col[cell]);
  };

  const backjump = (depth: number): void => {
    const keep = depthStarts[depth];
    while (trail.length > keep) grid[trail.pop()!] = UNKNOWN;
    depthStarts.length = depth;
    watchHead = keep;
    queued.fill(0);
    queue.length = 0;
  };

  const propagate = (): number => {
    let lineHead = 0;
    while (lineHead < queue.length || watchHead < trail.length) {
      if (watchHead < trail.length) {
        const cell = trail[watchHead++];
        const falsified = 2 * cell + 1 - grid[cell];
        const watching = watchers[falsified];
        for (let i = 0; i < watching.length;) {
          if (++clauseWork > options.maxClauseWork) return BUDGET_SPENT;
          const id = watching[i];
          const { literals, watched } = clauses[id];
          const slot = literals[watched[0]] === falsified ? 0 : 1;
          const other = literals[watched[1 - slot]];
          if (grid[other >> 1] === (other & 1)) {
            i++;
            continue;
          }
          let replacement = -1;
          for (let j = 0; j < literals.length; j++) {
            if (++clauseWork > options.maxClauseWork) return BUDGET_SPENT;
            if (j === watched[1 - slot]) continue;
            const literal = literals[j];
            if (grid[literal >> 1] !== 1 - (literal & 1)) {
              replacement = j;
              break;
            }
          }
          if (replacement >= 0) {
            watched[slot] = replacement;
            watching[i] = watching[watching.length - 1];
            watching.pop();
            watchers[literals[replacement]].push(id);
          } else if (grid[other >> 1] === UNKNOWN) {
            assign(other >> 1, other & 1, lines.length + id);
            i++;
          } else {
            return lines.length + id;
          }
        }
        continue;
      }

      if (lineWork >= options.maxLineWork) return BUDGET_SPENT;
      const id = queue[lineHead++];
      queued[id] = 0;
      const cells = indices[id];
      const line = lines[id];
      let unknown = 0;
      for (let i = 0; i < cells.length; i++) {
        scratch[i] = grid[cells[i]];
        unknown += Number(scratch[i] === UNKNOWN);
      }
      lineWork++;
      if (!line.solve(scratch, unknown > 0)) return id;
      if (unknown === 0) continue;
      for (let i = 0; i < cells.length; i++) {
        if (scratch[i] !== UNKNOWN || line.possible[i] === 3) continue;
        assign(cells[i], line.possible[i] === 1 ? 0 : 1, id);
      }
    }
    queue.length = 0;
    return NO_CONFLICT;
  };

  // Reconstruct a reason as it was when the cell was assigned. For a
  // line reason, hold the cell at the opposite value and remove any
  // other assignments the contradiction does not need.
  const collectPremises = (why: number, current: number, before: number): number => {
    let size = 0;
    if (why >= lines.length) {
      const { literals } = clauses[why - lines.length];
      clauseWork += literals.length;
      if (clauseWork > options.maxClauseWork) return BUDGET_SPENT;
      for (const literal of literals) {
        const cell = literal >> 1;
        if (cell !== current) premises[size++] = cell;
      }
    } else {
      if (lineWork + 2 > options.maxLineWork) return BUDGET_SPENT;
      lineWork += 2;
      const cells = indices[why];
      let fixed = -1;
      for (let i = 0; i < cells.length; i++) {
        const cell = cells[i];
        if (cell === current) {
          fixed = i;
          scratch[i] = 1 - grid[cell];
        } else {
          scratch[i] = order[cell] < before ? grid[cell] : UNKNOWN;
        }
      }
      lines[why].explainContradiction(scratch, retained, fixed);
      for (let i = 0; i < cells.length; i++) {
        if (i !== fixed && retained[i]) premises[size++] = cells[i];
      }
    }
    return size;
  };

  // Resolve backwards until the new clause has just one literal at the
  // conflict level. It will force that literal at the next lower level
  // appearing in the clause, skipping unrelated decisions.
  const analyze = (conflict: number): number[] | null => {
    let before = trail.length;
    let size = collectPremises(conflict, UNKNOWN, before);
    if (size === BUDGET_SPENT) return null;
    let depth = 0;
    for (let i = 0; i < size; i++) depth = Math.max(depth, level[premises[i]]);
    if (depth === 0) return [];

    const learned = [0];
    conflictNumber++;
    let pending = 0;
    while (true) {
      for (let i = 0; i < size; i++) {
        const cell = premises[i];
        const at = level[cell];
        if (at === 0 || seen[cell] === conflictNumber) continue;
        seen[cell] = conflictNumber;
        activity[cell] += bump;
        if (at === depth) pending++;
        else learned.push(2 * cell + 1 - grid[cell]);
      }
      let current: number;
      do {
        current = trail[--before];
        if (++clauseWork > options.maxClauseWork) return null;
      } while (level[current] !== depth || seen[current] !== conflictNumber);
      if (--pending === 0) {
        learned[0] = 2 * current + 1 - grid[current];
        break;
      }
      size = collectPremises(reason[current], current, before);
      if (size === BUDGET_SPENT) return null;
    }
    bump *= 1.04;
    if (bump > 1e40) {
      bump *= 1e-40;
      for (let i = 0; i < activity.length; i++) activity[i] *= 1e-40;
    }
    return learned;
  };

  for (let id = 0; id < lines.length; id++) enqueue(id);
  while (true) {
    const conflict = propagate();
    if (conflict === BUDGET_SPENT) break;
    if (conflict !== NO_CONFLICT) {
      const learned = depthStarts.length === 0 ? [] : analyze(conflict);
      if (learned === null) break;
      if (learned.length === 0) {
        inconsistent = true;
        break;
      }
      let depth = 0;
      let second = 1;
      for (let i = 1; i < learned.length; i++) {
        const at = level[learned[i] >> 1];
        if (at > depth) {
          depth = at;
          second = i;
        }
      }
      backjump(depth);
      let because = UNKNOWN;
      if (learned.length > 1) {
        const id = clauses.length;
        clauses.push({ literals: learned, watched: [0, second] });
        watchers[learned[0]].push(id);
        watchers[learned[second]].push(id);
        because = lines.length + id;
      }
      const forced = learned[0];
      assign(forced >> 1, forced & 1, because);
      continue;
    }

    if (trail.length === total) {
      return { grid, known: total, solved: true, inconsistent: false, decisions, lineWork, sweeps, clauseWork };
    }
    if (trail.length > bestKnown) {
      bestKnown = trail.length;
      best = grid.slice();
    }
    if (decisions >= options.maxDecisions) break;

    const refresh = decisions === 0 ? 8 : decisions % options.sweepPeriod === 0 ? 2 : 0;
    const sweepCount = Math.min(options.maxSweeps - sweeps, refresh);
    for (let i = 0; i < sweepCount; i++) beliefs.sweep(grid, options.columnsFirst);
    sweeps += sweepCount;
    let next = UNKNOWN;
    let score = -1;
    for (let step = 0; step < total; step++) {
      const cell = options.reverseOrder ? total - 1 - step : step;
      if (grid[cell] !== UNKNOWN) continue;
      const odds = beliefs.odds(cell);
      const bias = Math.abs(odds - 1) / (odds + 1);
      const value = bias + 0.25 * Math.min(1, activity[cell] / bump);
      if (value > score) {
        score = value;
        next = cell;
      }
    }
    decisions++;
    depthStarts.push(trail.length);
    assign(next, Number(beliefs.odds(next) >= 1), UNKNOWN);
  }
  return { grid: best, known: bestKnown, solved: false, inconsistent, decisions, lineWork, sweeps, clauseWork };
}
