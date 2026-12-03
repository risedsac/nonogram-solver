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
  preferredGrid?: Int8Array;
  guideStrength?: number;
  activityWeight?: number;
  restartConflicts?: number;
  maxOdds?: number;
  minimizeLearned?: number;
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
  const unknown = Int32Array.from(lines, line => line.length);
  const indices = lines.map((line, i) =>
    Int32Array.from({ length: line.length }, (_, j) =>
      i < height ? i * width + j : j * width + i - height),
  );
  const scratch = new Int8Array(Math.max(width, height));
  const retained = new Uint8Array(scratch.length);
  const premises = new Int32Array(total);
  const activity = new Float64Array(total);
  const bias = new Float64Array(total);
  const phase = new Uint8Array(total);
  const seen = new Int32Array(total);
  const inClause = new Uint8Array(total);
  const queue: number[] = [];
  const queued = new Uint8Array(lines.length);
  const clauses: LearnedClause[] = [];
  const watchers = Array.from({ length: total * 2 }, (): number[] => []);
  const beliefs = new GridBeliefs(puzzle.rowClues, puzzle.colClues, width, height, options.maxOdds);
  let watchHead = 0;
  let decisions = 0;
  let lineWork = 0;
  let clauseWork = 0;
  let sweeps = 0;
  let conflictNumber = 0;
  let bump = 1;
  let inconsistent = false;
  let restartInterval = options.restartConflicts ?? Infinity;
  let nextRestart = restartInterval;
  let refreshBeliefs = true;
  const activityWeight = options.activityWeight ?? 0.25;
  const guideStrength = options.guideStrength ?? 3;
  const firstCell = options.reverseOrder ? total - 1 : 0;
  const pastLastCell = options.reverseOrder ? -1 : total;
  const direction = options.reverseOrder ? -1 : 1;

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
    unknown[row[cell]]--;
    unknown[col[cell]]--;
    // Adding a value already forced by a line leaves that line closed.
    if (row[cell] !== because) enqueue(row[cell]);
    if (col[cell] !== because) enqueue(col[cell]);
  };

  const backjump = (depth: number): void => {
    const keep = depthStarts[depth];
    while (trail.length > keep) {
      const cell = trail.pop()!;
      grid[cell] = UNKNOWN;
      unknown[row[cell]]++;
      unknown[col[cell]]++;
    }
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
      for (let i = 0; i < cells.length; i++) scratch[i] = grid[cells[i]];
      lineWork++;
      if (unknown[id] === 0) {
        if (!line.matches(scratch)) return id;
        continue;
      }
      if (!line.solve(scratch)) return id;
      for (let i = 0; i < cells.length; i++) {
        if (scratch[i] !== UNKNOWN || line.possible[i] === 3) continue;
        assign(cells[i], line.possible[i] === 1 ? 0 : 1, id);
      }
    }
    queue.length = 0;
    return NO_CONFLICT;
  };

  const refreshScores = (count: number): void => {
    const steps = Math.min(options.maxSweeps - sweeps, count);
    for (let i = 0; i < steps; i++) beliefs.sweep(grid, unknown, options.columnsFirst);
    sweeps += steps;
    // Beliefs can stay unchanged for several decisions, including after a
    // backjump. Cache the preference for every cell that might reopen.
    for (let cell = 0; cell < total; cell++) {
      let odds = beliefs.odds(cell);
      const preferred = options.preferredGrid?.[cell];
      if (preferred === 0) odds /= guideStrength;
      if (preferred === 1) odds *= guideStrength;
      bias[cell] = Math.abs(odds - 1) / (odds + 1);
      phase[cell] = Number(odds >= 1);
    }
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

  // Drop a learned literal if the earlier assignments still in the clause
  // reproduce its original implication. Root facts are always available.
  const minimize = (learned: number[], limit: number): void => {
    for (const literal of learned) inClause[literal >> 1] = 1;
    let write = 1;
    for (let i = 1; i < learned.length; i++) {
      const literal = learned[i];
      const cell = literal >> 1;
      const why = reason[cell];
      let implied = false;
      if (limit > 0 && why >= 0 && why < lines.length && lineWork < options.maxLineWork) {
        limit--;
        lineWork++;
        const cells = indices[why];
        for (let j = 0; j < cells.length; j++) {
          const other = cells[j];
          if (other === cell) scratch[j] = literal & 1;
          else scratch[j] = level[other] === 0 || (inClause[other] && order[other] < order[cell])
            ? grid[other] : UNKNOWN;
        }
        implied = !lines[why].solve(scratch, false);
      }
      if (implied) inClause[cell] = 0;
      else learned[write++] = literal;
    }
    learned.length = write;
    for (const literal of learned) inClause[literal >> 1] = 0;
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
      if (options.minimizeLearned && learned.length > 2) minimize(learned, options.minimizeLearned);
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

    if (conflictNumber >= nextRestart) {
      if (depthStarts.length > 0) backjump(0);
      restartInterval = Math.ceil(restartInterval * 1.5);
      nextRestart = conflictNumber + restartInterval;
      refreshBeliefs = true;
    }
    if (refreshBeliefs) refreshScores(8);
    else if (sweeps < options.maxSweeps && decisions % options.sweepPeriod === 0) refreshScores(2);
    refreshBeliefs = false;
    let next = UNKNOWN;
    let score = -1;
    for (let cell = firstCell; cell !== pastLastCell; cell += direction) {
      if (grid[cell] !== UNKNOWN) continue;
      const value = bias[cell] + activityWeight * Math.min(1, activity[cell] / bump);
      if (value > score) {
        score = value;
        next = cell;
      }
    }
    decisions++;
    depthStarts.push(trail.length);
    assign(next, phase[next], UNKNOWN);
  }
  return { grid: best, known: bestKnown, solved: false, inconsistent, decisions, lineWork, sweeps, clauseWork };
}
