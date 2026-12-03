// Nonogram solver core: exact line propagation (generalized arc consistency
// via a per-line automaton DP), probing with common-consequence merging, and
// depth-first search with strong-branching heuristics.
//
// Grid encoding: Int8Array, row-major; -1 unknown, 0 empty, 1 filled.
// The solver is deterministic for a given puzzle under a work budget
// (maxNodes / maxLinesProcessed / maxLocalSearchSteps): tie-breaking never
// uses unseeded randomness and the wall clock is only read when a caller
// explicitly passes a deadline/time limit (CLI/test convenience).

export interface Puzzle {
  width: number;
  height: number;
  rowClues: number[][];
  colClues: number[][];
}

export interface SolveOptions {
  /** Absolute deadline on the performance.now() clock. */
  deadlineMs?: number;
  /** Relative budget; ignored when deadlineMs is set. */
  timeLimitMs?: number;
  /** Cap on search nodes (branch points). Default: unbounded. */
  maxNodes?: number;
  /** Cap on line-DP evaluations (propagation work). Default: unbounded. */
  maxLinesProcessed?: number;
  /** Cap on min-conflicts local-search steps. Default: unbounded. */
  maxLocalSearchSteps?: number;
  /** Set false to disable probing (pure propagation + branching). */
  probing?: boolean;
  /** Set false to disable the local-search phase. */
  localSearch?: boolean;
  /** Seed for the (deterministic) local search. Default: derived from clues. */
  seed?: number;
}

export interface SolveResult {
  grid: Int8Array;
  solved: boolean;
  known: number;
  total: number;
  nodes: number;
  probes: number;
  localSearchSteps: number;
  linesProcessed: number;
  elapsedMs: number;
  timedOut: boolean;
}

const UNKNOWN = -1;
const EMPTY = 0;
const FILLED = 1;

/**
 * Automaton for one clue line. States are (blockIndex, currentRunLength);
 * runLength 0 means "between blocks". A forward/backward DP over the line
 * yields, for every cell, the set of values that occur in at least one
 * completion consistent with the currently known cells. Cells whose set is
 * a singleton are forced. This is exact: no completion is ever pruned.
 */
export class LineAutomaton {
  readonly length: number;
  private readonly stateCount: number;
  private readonly transEmpty: Int16Array;
  private readonly transFilled: Int16Array;
  private readonly accept: Uint8Array;
  private readonly start: number;
  private readonly words: number;
  private readonly wait: Uint32Array;
  private readonly advanceEmpty: Uint32Array;
  private readonly advanceFilled: Uint32Array;
  private readonly forward: Uint32Array;
  private readonly backward: Uint32Array;
  private readonly relaxed: Uint32Array;
  private costFwd: Int16Array | undefined;
  private costBwd: Int16Array | undefined;
  readonly possible: Uint8Array; // bit 1 = empty possible, bit 2 = filled possible

  constructor(clue: number[], length: number) {
    this.length = length;
    const k = clue.length;
    // State ids: for each block b, an offset; offset+0 = between blocks
    // before block b, offset+r (1..clue[b]) = inside block b with run r.
    // A final extra state represents "all blocks done, between blocks".
    const offsets: number[] = [];
    let count = 0;
    for (let b = 0; b < k; b++) {
      offsets.push(count);
      count += 1 + clue[b];
    }
    const doneState = count;
    count += 1;
    this.stateCount = count;
    this.start = k > 0 ? offsets[0] : doneState;
    this.transEmpty = new Int16Array(count).fill(-1);
    this.transFilled = new Int16Array(count).fill(-1);
    this.accept = new Uint8Array(count);
    this.accept[doneState] = 1;
    this.transEmpty[doneState] = doneState;
    for (let b = 0; b < k; b++) {
      const off = offsets[b];
      const len = clue[b];
      const nextBetween = b + 1 < k ? offsets[b + 1] : doneState;
      // Between blocks.
      this.transEmpty[off] = off;
      if (len >= 1) this.transFilled[off] = off + 1;
      // Inside block b.
      for (let r = 1; r <= len; r++) {
        if (r < len) this.transFilled[off + r] = off + r + 1;
        if (r === len) {
          this.transEmpty[off + r] = nextBetween;
          if (b === k - 1) this.accept[off + r] = 1;
        }
      }
    }
    // The bitset automaton merges the two accepting states. Once the
    // last block is complete its state waits for any trailing empties.
    const words = Math.ceil(doneState / 32) || 1;
    this.words = words;
    this.wait = new Uint32Array(words);
    this.advanceEmpty = new Uint32Array(words);
    this.advanceFilled = new Uint32Array(words);
    for (let state = 0; state < Math.max(1, doneState); state++) {
      const word = state >>> 5;
      const bit = 1 << (state & 31);
      if (this.transEmpty[state] === state || this.accept[state]) this.wait[word] |= bit;
      else if (this.transEmpty[state] >= 0) this.advanceEmpty[word] |= bit;
      if (this.transFilled[state] >= 0) this.advanceFilled[word] |= bit;
    }
    this.forward = new Uint32Array((length + 1) * words);
    this.backward = new Uint32Array(words);
    this.relaxed = new Uint32Array(words);
    this.possible = new Uint8Array(length);
  }

  /** Check the runs of an already assigned line. */
  matches(line: Int8Array): boolean {
    let state = this.start;
    for (let i = 0; i < this.length; i++) {
      state = (line[i] === FILLED ? this.transFilled : this.transEmpty)[state];
      if (state < 0) return false;
    }
    return this.accept[state] === 1;
  }

  /**
   * Test feasibility from the known cells in `line`. Unless only a
   * feasibility check was requested, also fill `possible` on success.
   */
  solve(line: Int8Array, findSupports = true): boolean {
    if (this.words === 2) return this.solveTwoWords(line, findSupports);
    const n = this.length;
    const words = this.words;
    const forward = this.forward;
    const backward = this.backward;
    const wait = this.wait;
    const advanceEmpty = this.advanceEmpty;
    const advanceFilled = this.advanceFilled;
    // Conflict explanations reuse this table for their suffix states.
    forward.fill(0, 0, words);
    forward[0] = 1;
    let next = words;
    for (let pos = 0; pos < n; pos++, next += words) {
      const cell = line[pos];
      const empty = cell !== FILLED ? -1 : 0;
      const filled = cell !== EMPTY ? -1 : 0;
      let carry = 0;
      let reachable = 0;
      for (let w = 0; w < words; w++) {
        const states = forward[next - words + w];
        const advance = states & ((advanceEmpty[w] & empty) | (advanceFilled[w] & filled));
        const successors = (states & wait[w] & empty) | (advance << 1) | carry;
        carry = advance >>> 31;
        forward[next + w] = successors;
        reachable |= successors;
      }
      if (reachable === 0) return false;
    }
    const finalState = Math.max(0, this.stateCount - 2);
    const finalBit = 1 << (finalState & 31);
    if ((forward[n * words + (finalState >>> 5)] & finalBit) === 0) return false;
    if (!findSupports) return true;

    backward.fill(0);
    backward[finalState >>> 5] = finalBit;
    for (let pos = n - 1, base = pos * words; pos >= 0; pos--, base -= words) {
      const cell = line[pos];
      const empty = cell !== FILLED ? -1 : 0;
      const filled = cell !== EMPTY ? -1 : 0;
      let carry = 0;
      let supportEmpty = 0;
      let supportFilled = 0;
      for (let w = words - 1; w >= 0; w--) {
        const states = backward[w];
        const shifted = (states >>> 1) | carry;
        carry = states << 31;
        const allowEmpty = ((states & wait[w]) | (shifted & advanceEmpty[w])) & empty;
        const allowFilled = shifted & advanceFilled[w] & filled;
        backward[w] = allowEmpty | allowFilled;
        supportEmpty |= forward[base + w] & allowEmpty;
        supportFilled |= forward[base + w] & allowFilled;
      }
      this.possible[pos] = Number(supportEmpty !== 0) + 2 * Number(supportFilled !== 0);
    }
    return true;
  }

  // Most contest-sized lines use two words. Keep their states in locals
  // and save the forward states needed to recover exact supports.
  private solveTwoWords(line: Int8Array, findSupports: boolean): boolean {
    const forward = this.forward;
    const waitLo = this.wait[0];
    const waitHi = this.wait[1];
    const emptyLo = this.advanceEmpty[0];
    const emptyHi = this.advanceEmpty[1];
    const filledLo = this.advanceFilled[0];
    const filledHi = this.advanceFilled[1];
    let lo = 1;
    let hi = 0;
    forward[0] = lo;
    forward[1] = hi;
    for (let pos = 0, next = 2; pos < this.length; pos++, next += 2) {
      const cell = line[pos];
      const empty = cell !== FILLED ? -1 : 0;
      const filled = cell !== EMPTY ? -1 : 0;
      const goLo = lo & ((emptyLo & empty) | (filledLo & filled));
      const goHi = hi & ((emptyHi & empty) | (filledHi & filled));
      lo = (lo & waitLo & empty) | (goLo << 1);
      hi = (hi & waitHi & empty) | (goHi << 1) | (goLo >>> 31);
      if ((lo | hi) === 0) return false;
      forward[next] = lo;
      forward[next + 1] = hi;
    }
    const finalBit = 1 << ((this.stateCount - 2) & 31);
    if ((hi & finalBit) === 0) return false;
    if (!findSupports) return true;

    lo = 0;
    hi = finalBit;
    for (let pos = this.length - 1, base = pos * 2; pos >= 0; pos--, base -= 2) {
      const cell = line[pos];
      const empty = cell !== FILLED ? -1 : 0;
      const filled = cell !== EMPTY ? -1 : 0;
      const shiftLo = (lo >>> 1) | (hi << 31);
      const shiftHi = hi >>> 1;
      const allowEmptyLo = ((lo & waitLo) | (shiftLo & emptyLo)) & empty;
      const allowEmptyHi = ((hi & waitHi) | (shiftHi & emptyHi)) & empty;
      const allowFilledLo = shiftLo & filledLo & filled;
      const allowFilledHi = shiftHi & filledHi & filled;
      lo = allowEmptyLo | allowFilledLo;
      hi = allowEmptyHi | allowFilledHi;
      const supportEmpty = (forward[base] & allowEmptyLo) | (forward[base + 1] & allowEmptyHi);
      const supportFilled = (forward[base] & allowFilledLo) | (forward[base + 1] & allowFilledHi);
      this.possible[pos] = Number(supportEmpty !== 0) + 2 * Number(supportFilled !== 0);
    }
    return true;
  }

  /**
   * Mark known cells sufficient to explain an infeasible line. At each
   * position, drop its restriction if the already-relaxed prefix still
   * cannot connect to the original suffix. A forced cell's opposite value
   * can be held fixed to explain the implication.
   */
  explainContradiction(line: Int8Array, retained: Uint8Array, fixed = -1): void {
    const words = this.words;
    const suffix = this.forward;
    const wait = this.wait;
    const advanceEmpty = this.advanceEmpty;
    const advanceFilled = this.advanceFilled;
    const end = this.length * words;
    suffix.fill(0, end);
    const finalState = Math.max(0, this.stateCount - 2);
    suffix[end + (finalState >>> 5)] = 1 << (finalState & 31);
    for (let pos = this.length - 1, base = end - words; pos >= 0; pos--, base -= words) {
      const empty = line[pos] !== FILLED ? -1 : 0;
      const filled = line[pos] !== EMPTY ? -1 : 0;
      let carry = 0;
      for (let w = words - 1; w >= 0; w--) {
        const states = suffix[base + words + w];
        const shifted = (states >>> 1) | carry;
        carry = states << 31;
        suffix[base + w] = (((states & wait[w]) | (shifted & advanceEmpty[w])) & empty) |
          (shifted & advanceFilled[w] & filled);
      }
    }

    const prefix = this.backward;
    const relaxed = this.relaxed;
    prefix.fill(0);
    prefix[0] = 1;
    for (let pos = 0, next = words; pos < this.length; pos++, next += words) {
      const cell = line[pos];
      let compatible = 0;
      let carry = 0;
      for (let w = 0; w < words; w++) {
        const states = prefix[w];
        const advances = states & (advanceEmpty[w] | advanceFilled[w]);
        const successors = (states & wait[w]) | (advances << 1) | carry;
        carry = advances >>> 31;
        relaxed[w] = successors;
        compatible |= successors & suffix[next + w];
      }
      const keep = cell !== UNKNOWN && (pos === fixed || compatible !== 0);
      retained[pos] = Number(keep);
      if (!keep) {
        prefix.set(relaxed);
        continue;
      }
      const advance = cell === FILLED ? advanceFilled : advanceEmpty;
      const empty = cell === EMPTY ? -1 : 0;
      carry = 0;
      for (let w = 0; w < words; w++) {
        const states = prefix[w];
        const advances = states & advance[w];
        prefix[w] = (states & wait[w] & empty) | (advances << 1) | carry;
        carry = advances >>> 31;
      }
    }
  }

  /**
   * For a fully assigned binary line, compute its cost (minimum number of
   * flips to reach a pattern matching the clue) and, into `deltas`, the
   * change in cost if each single cell were flipped. Min-plus DP in both
   * directions gives every cell's flip delta in O(length * states).
   */
  costDeltas(line: Int8Array, deltas: Int16Array): number {
    const n = this.length;
    const S = this.stateCount;
    const INF = 30000;
    const fwd = this.costFwd ??= new Int16Array((n + 1) * S);
    const bwd = this.costBwd ??= new Int16Array((n + 1) * S);
    fwd.fill(INF);
    bwd.fill(INF);
    fwd[this.start] = 0;
    for (let pos = 0; pos < n; pos++) {
      const cell = line[pos];
      const base = pos * S;
      const next = base + S;
      for (let s = 0; s < S; s++) {
        const cur = fwd[base + s];
        if (cur === INF) continue;
        const t0 = this.transEmpty[s];
        if (t0 >= 0) {
          const v = cur + (cell === EMPTY ? 0 : 1);
          if (v < fwd[next + t0]) fwd[next + t0] = v;
        }
        const t1 = this.transFilled[s];
        if (t1 >= 0) {
          const v = cur + (cell === FILLED ? 0 : 1);
          if (v < fwd[next + t1]) fwd[next + t1] = v;
        }
      }
    }
    const endBase = n * S;
    let total = INF;
    for (let s = 0; s < S; s++) {
      if (this.accept[s]) {
        bwd[endBase + s] = 0;
        if (fwd[endBase + s] < total) total = fwd[endBase + s];
      }
    }
    for (let pos = n - 1; pos >= 0; pos--) {
      const cell = line[pos];
      const base = pos * S;
      const next = base + S;
      for (let s = 0; s < S; s++) {
        let best = INF;
        const t0 = this.transEmpty[s];
        if (t0 >= 0 && bwd[next + t0] !== INF) {
          best = Math.min(best, bwd[next + t0] + (cell === EMPTY ? 0 : 1));
        }
        const t1 = this.transFilled[s];
        if (t1 >= 0 && bwd[next + t1] !== INF) {
          best = Math.min(best, bwd[next + t1] + (cell === FILLED ? 0 : 1));
        }
        bwd[base + s] = best;
      }
    }
    for (let pos = 0; pos < n; pos++) {
      const cell = line[pos];
      const base = pos * S;
      const next = base + S;
      // Best distance to a valid pattern with each value at this cell.
      let bestSame = INF;
      let bestFlipped = INF;
      for (let s = 0; s < S; s++) {
        const cur = fwd[base + s];
        if (cur === INF) continue;
        const tSame = cell === EMPTY ? this.transEmpty[s] : this.transFilled[s];
        if (tSame >= 0 && bwd[next + tSame] !== INF) {
          bestSame = Math.min(bestSame, cur + bwd[next + tSame]);
        }
        const tFlip = cell === EMPTY ? this.transFilled[s] : this.transEmpty[s];
        if (tFlip >= 0 && bwd[next + tFlip] !== INF) {
          bestFlipped = Math.min(bestFlipped, cur + 1 + bwd[next + tFlip]);
        }
      }
      // After flipping, patterns matching the new value get 1 closer and
      // patterns matching the old value get 1 farther.
      const newCost = Math.min(bestFlipped - 1, bestSame + 1);
      deltas[pos] = newCost - total;
    }
    return total;
  }
}

interface BranchHint {
  index: number;
  /** Preferred first value (0 or 1). */
  firstValue: number;
  score: number;
}

export class NonogramSolver {
  private readonly puzzle: Puzzle;
  private readonly width: number;
  private readonly height: number;
  private readonly rowLines: LineAutomaton[];
  private readonly colLines: LineAutomaton[];
  private readonly lineScratch: Int8Array;
  private deadline = Number.POSITIVE_INFINITY;
  private maxNodes = Number.POSITIVE_INFINITY;
  private maxLinesProcessed = Number.POSITIVE_INFINITY;
  private maxLocalSearchSteps = Number.POSITIVE_INFINITY;
  private probingEnabled = true;
  private nodes = 0;
  private probes = 0;
  private localSearchSteps = 0;
  private linesProcessed = 0;
  private timedOut = false;
  private bestGrid: Int8Array;
  private guide: Int8Array | null = null;
  private bestKnown = -1;
  private timeCheckCounter = 0;

  constructor(puzzle: Puzzle) {
    this.puzzle = puzzle;
    this.width = puzzle.width;
    this.height = puzzle.height;
    this.rowLines = puzzle.rowClues.map((c) => new LineAutomaton(c, puzzle.width));
    this.colLines = puzzle.colClues.map((c) => new LineAutomaton(c, puzzle.height));
    this.lineScratch = new Int8Array(Math.max(puzzle.width, puzzle.height));
    this.bestGrid = new Int8Array(puzzle.width * puzzle.height).fill(UNKNOWN);
  }

  solve(options: SolveOptions = {}): SolveResult {
    // Only touch the wall clock when a deadline was explicitly requested;
    // work-budget runs (the contest path) must not read it at all.
    const clockMode =
      options.deadlineMs !== undefined || options.timeLimitMs !== undefined;
    const started = clockMode ? performance.now() : 0;
    this.deadline =
      options.deadlineMs ??
      (options.timeLimitMs !== undefined
        ? started + options.timeLimitMs
        : Number.POSITIVE_INFINITY);
    this.maxNodes = options.maxNodes ?? Number.POSITIVE_INFINITY;
    this.maxLinesProcessed =
      options.maxLinesProcessed ?? Number.POSITIVE_INFINITY;
    this.maxLocalSearchSteps =
      options.maxLocalSearchSteps ?? Number.POSITIVE_INFINITY;
    if (!clockMode) {
      // Deterministic default work caps so a budget-less run still ends.
      const area = this.width * this.height;
      if (!Number.isFinite(this.maxLocalSearchSteps))
        this.maxLocalSearchSteps = Math.max(20000, area * 6);
      if (!Number.isFinite(this.maxLinesProcessed))
        this.maxLinesProcessed = Math.max(50000, area * 20);
      if (!Number.isFinite(this.maxNodes)) this.maxNodes = 20000;
    }
    this.probingEnabled = options.probing !== false;
    this.nodes = 0;
    this.probes = 0;
    this.localSearchSteps = 0;
    this.linesProcessed = 0;
    this.timedOut = false;
    this.bestKnown = -1;
    this.guide = null;
    this.bestGrid = new Int8Array(this.width * this.height).fill(UNKNOWN);

    const grid = new Int8Array(this.width * this.height).fill(UNKNOWN);
    let result: Int8Array | null = null;
    const initialChanged = this.propagate(grid, null);
    if (initialChanged >= 0) {
      const total = grid.length;
      const unknown = total - initialChanged;
      this.recordBest(grid, initialChanged);
      if (unknown === 0) {
        result = grid;
      } else {
        // Sparse random puzzles barely propagate; exact search then
        // thrashes, while min-conflicts local search can find one of the
        // (typically many) solutions. When propagation already decided a
        // good share of the grid, exact search is usually far faster, so
        // it goes first and local search only gets a middle slice.
        const localEnabled = options.localSearch !== false && unknown > 120;
        const knownFraction = initialChanged / total;
        const localFirst = localEnabled && knownFraction < 0.02;
        if (localFirst) {
          const localDeadline = Number.isFinite(this.deadline)
            ? performance.now() +
              Math.max(0, (this.deadline - performance.now()) * 0.35)
            : Number.POSITIVE_INFINITY;
          result = this.localSearch(grid, localDeadline, options.seed);
        }
        if (result === null && !this.outOfTime()) {
          result = this.search(grid, 0, countUnknown(grid));
        }
      }
    }
    const elapsedMs = clockMode ? performance.now() - started : 0;
    const finalGrid = result ?? this.bestGrid;
    const known = countKnown(finalGrid);
    return {
      grid: finalGrid,
      solved: result !== null && known === finalGrid.length,
      known,
      total: finalGrid.length,
      nodes: this.nodes,
      probes: this.probes,
      localSearchSteps: this.localSearchSteps,
      linesProcessed: this.linesProcessed,
      elapsedMs,
      timedOut: this.timedOut,
    };
  }

  private recordBest(grid: Int8Array, knownCount?: number): void {
    const known = knownCount ?? countKnown(grid);
    if (known > this.bestKnown) {
      this.bestKnown = known;
      this.bestGrid = grid.slice();
    }
  }

  /** True when any budget (work caps, or an explicit deadline) is spent. */
  private outOfTime(): boolean {
    if (this.timedOut) return true;
    if (
      this.nodes >= this.maxNodes ||
      this.linesProcessed >= this.maxLinesProcessed
    ) {
      this.timedOut = true;
      return true;
    }
    if (!Number.isFinite(this.deadline)) return false;
    // performance.now() on every node is wasteful; sample it.
    if ((++this.timeCheckCounter & 63) !== 0) return false;
    if (performance.now() >= this.deadline) {
      this.timedOut = true;
      return true;
    }
    return false;
  }

  /**
   * Propagate forced cells to a fixed point, in place.
   * `seedLines` limits the initial dirty set (line ids: rows 0..H-1,
   * cols H..H+W-1); null seeds every line. The grid outside the seeded
   * lines' reach must already be propagation-closed for seeding to be
   * sound — true for children of a propagated parent.
   * Returns the number of newly decided cells, or -1 on contradiction.
   */
  private propagate(
    grid: Int8Array,
    seedLines: number[] | null,
    changedList?: number[],
  ): number {
    const W = this.width;
    const H = this.height;
    const queue: number[] = [];
    const inQueue = new Uint8Array(H + W);
    const push = (id: number): void => {
      if (!inQueue[id]) {
        inQueue[id] = 1;
        queue.push(id);
      }
    };
    if (seedLines === null) {
      for (let i = 0; i < H + W; i++) push(i);
    } else {
      for (const id of seedLines) push(id);
    }
    const scratch = this.lineScratch;
    let changed = 0;
    let head = 0;
    while (head < queue.length) {
      const id = queue[head++];
      inQueue[id] = 0;
      this.linesProcessed++;
      if (id < H) {
        const r = id;
        const base = r * W;
        for (let c = 0; c < W; c++) scratch[c] = grid[base + c];
        const line = this.rowLines[r];
        if (!line.solve(scratch)) return -1;
        for (let c = 0; c < W; c++) {
          if (grid[base + c] !== UNKNOWN) continue;
          const mask = line.possible[c];
          if (mask === 1 || mask === 2) {
            grid[base + c] = mask === 1 ? EMPTY : FILLED;
            changed++;
            changedList?.push(base + c);
            push(H + c);
          }
        }
      } else {
        const c = id - H;
        for (let r = 0; r < H; r++) scratch[r] = grid[r * W + c];
        const line = this.colLines[c];
        if (!line.solve(scratch)) return -1;
        for (let r = 0; r < H; r++) {
          const idx = r * W + c;
          if (grid[idx] !== UNKNOWN) continue;
          const mask = line.possible[r];
          if (mask === 1 || mask === 2) {
            grid[idx] = mask === 1 ? EMPTY : FILLED;
            changed++;
            changedList?.push(idx);
            push(r);
          }
        }
      }
    }
    return changed;
  }

  /** Ranked unknown cells worth probing/branching on. */
  private candidates(grid: Int8Array, limit: number): number[] {
    const W = this.width;
    const H = this.height;
    const rowUnknown = new Int32Array(H);
    const colUnknown = new Int32Array(W);
    const rowFilledLeft = new Int32Array(H);
    const colFilledLeft = new Int32Array(W);
    for (let r = 0; r < H; r++) {
      rowFilledLeft[r] = sum(this.puzzle.rowClues[r]);
    }
    for (let c = 0; c < W; c++) {
      colFilledLeft[c] = sum(this.puzzle.colClues[c]);
    }
    for (let r = 0; r < H; r++) {
      const base = r * W;
      for (let c = 0; c < W; c++) {
        const v = grid[base + c];
        if (v === UNKNOWN) {
          rowUnknown[r]++;
          colUnknown[c]++;
        } else if (v === FILLED) {
          rowFilledLeft[r]--;
          colFilledLeft[c]--;
        }
      }
    }
    interface Scored {
      index: number;
      score: number;
    }
    const scored: Scored[] = [];
    let bestIndex = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let r = 0; r < H; r++) {
      if (rowUnknown[r] === 0) continue;
      const base = r * W;
      const rowP = rowFilledLeft[r] / rowUnknown[r];
      for (let c = 0; c < W; c++) {
        const idx = base + c;
        if (grid[idx] !== UNKNOWN) continue;
        const colP = colFilledLeft[c] / colUnknown[c];
        const p = (rowP + colP) / 2;
        // Prefer cells in nearly-decided lines (MRV-like), with balanced
        // fill probability (both branches plausible), touching known cells.
        let neighbours = 0;
        if (r > 0 && grid[idx - W] !== UNKNOWN) neighbours++;
        if (r + 1 < H && grid[idx + W] !== UNKNOWN) neighbours++;
        if (c > 0 && grid[idx - 1] !== UNKNOWN) neighbours++;
        if (c + 1 < W && grid[idx + 1] !== UNKNOWN) neighbours++;
        const tightness =
          2 / (rowUnknown[r] + colUnknown[c]) + 1 / Math.min(rowUnknown[r], colUnknown[c]);
        const balance = 1 - Math.abs(p - 0.5) * 2;
        const score = tightness * (0.55 + 0.45 * balance) + neighbours * 0.004;
        if (limit === 1) {
          if (score > bestScore) {
            bestScore = score;
            bestIndex = idx;
          }
        } else {
          scored.push({ index: idx, score });
        }
      }
    }
    if (limit === 1) return bestIndex < 0 ? [] : [bestIndex];
    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    // Keep some diversity: at most 2 candidates per row and per column.
    const perRow = new Int32Array(H);
    const perCol = new Int32Array(W);
    const picked: number[] = [];
    for (const { index } of scored) {
      if (picked.length >= limit) break;
      const r = Math.floor(index / W);
      const c = index % W;
      if (perRow[r] >= 2 || perCol[c] >= 2) continue;
      perRow[r]++;
      perCol[c]++;
      picked.push(index);
    }
    if (picked.length === 0 && scored.length > 0) picked.push(scored[0].index);
    return picked;
  }

  /**
   * Probe candidate cells: propagate both values. A contradiction forces
   * the other value; cells forced identically under both values are applied
   * outright. Mutates `grid` (assumed propagation-closed on entry, and left
   * propagation-closed). Returns a branch hint for the most informative
   * probed cell, or null. Returns "contradiction" via the flag object.
   */
  private probe(
    grid: Int8Array,
    depth: number,
    unknownCount: number,
  ): { contradiction: boolean; hint: BranchHint | null; unknownCount: number } {
    const W = this.width;
    const H = this.height;
    let candidateLimit: number;
    let maxRounds: number;
    if (depth === 0) {
      candidateLimit = 28;
      maxRounds = 8;
    } else if (depth <= 3) {
      candidateLimit = 16;
      maxRounds = 3;
    } else if (depth <= 8 || unknownCount <= 240) {
      candidateLimit = 8;
      maxRounds = 1;
    } else {
      return { contradiction: false, hint: null, unknownCount };
    }
    let hint: BranchHint | null = null;
    for (let round = 0; round < maxRounds; round++) {
      if (this.outOfTime()) break;
      const cands = this.candidates(grid, candidateLimit);
      if (cands.length === 0) break;
      let progressed = false;
      for (const idx of cands) {
        if (grid[idx] !== UNKNOWN) continue;
        if (this.outOfTime()) break;
        const r = Math.floor(idx / W);
        const c = idx % W;
        const branches: (Int8Array | null)[] = [null, null];
        const branchChanged: number[][] = [[], []];
        const branchUnknown = [0, 0];
        for (let v = 0; v <= 1; v++) {
          this.probes++;
          const child = grid.slice();
          child[idx] = v;
          const changedCount = this.propagate(child, [r, H + c], branchChanged[v]);
          if (changedCount >= 0) {
            branches[v] = child;
            branchUnknown[v] = unknownCount - 1 - changedCount;
          }
        }
        const [emptyBranch, filledBranch] = branches;
        if (emptyBranch === null && filledBranch === null) {
          return { contradiction: true, hint: null, unknownCount };
        }
        if (emptyBranch === null || filledBranch === null) {
          const survivor = (emptyBranch ?? filledBranch) as Int8Array;
          grid.set(survivor);
          unknownCount = branchUnknown[emptyBranch === null ? 1 : 0];
          this.recordBest(grid, grid.length - unknownCount);
          progressed = true;
          break; // candidate landscape changed; re-rank
        }
        // Common consequences of both values are unconditional.
        const common: number[] = [];
        const emptyChangedSet = new Set(branchChanged[0]);
        for (const i of branchChanged[1]) {
          if (emptyChangedSet.has(i) && emptyBranch[i] === filledBranch[i]) {
            common.push(i);
          }
        }
        if (emptyBranch[idx] === filledBranch[idx]) common.push(idx);
        // Score this cell as a branch point: reward balanced, deep cuts.
        const before = unknownCount;
        const cutEmpty = before - branchUnknown[0];
        const cutFilled = before - branchUnknown[1];
        const score = Math.min(cutEmpty, cutFilled) * 4 + cutEmpty + cutFilled;
        if (hint === null || score > hint.score) {
          hint = {
            index: idx,
            firstValue: branchUnknown[1] <= branchUnknown[0] ? FILLED : EMPTY,
            score,
          };
        }
        if (common.length > 0) {
          const seed = new Set<number>();
          for (const i of common) {
            grid[i] = emptyBranch[i];
            seed.add(Math.floor(i / W));
            seed.add(H + (i % W));
          }
          const extraChanged = this.propagate(grid, [...seed]);
          if (extraChanged < 0) {
            return { contradiction: true, hint: null, unknownCount };
          }
          unknownCount -= common.length + extraChanged;
          this.recordBest(grid, grid.length - unknownCount);
          progressed = true;
          break;
        }
      }
      if (!progressed) break;
      if (unknownCount === 0) break;
    }
    return { contradiction: false, hint, unknownCount };
  }

  /**
   * Min-conflicts local search over the cells left unknown by propagation
   * (forced cells stay fixed). Cost of a line = minimum flips to a pattern
   * matching its clue; total cost 0 iff the grid is a solution. Flip deltas
   * for a whole line come from one DP, so each step only recomputes the
   * flipped cell's row and column. Deterministic for a given seed.
   */
  private localSearch(
    propagated: Int8Array,
    localDeadline: number,
    seedOption?: number,
  ): Int8Array | null {
    const W = this.width;
    const H = this.height;
    const total = W * H;
    let seed = seedOption ?? 0x9e3779b9;
    if (seedOption === undefined) {
      for (const clue of [...this.puzzle.rowClues, ...this.puzzle.colClues]) {
        for (const v of clue) seed = (Math.imul(seed ^ v, 2654435761) >>> 0) || 1;
        seed = (Math.imul(seed ^ 0x85ebca6b, 2246822519) >>> 0) || 1;
      }
    }
    let rngState = seed >>> 0 || 1;
    const random = (): number => {
      rngState = (rngState + 0x6d2b79f5) >>> 0;
      let t = rngState;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const fixed = new Uint8Array(total);
    const freeCells: number[] = [];
    for (let i = 0; i < total; i++) {
      if (propagated[i] !== UNKNOWN) fixed[i] = 1;
      else freeCells.push(i);
    }
    // Fill probability per free cell from remaining row/column clue mass.
    const rowP = new Float64Array(H).fill(0.5);
    const colP = new Float64Array(W).fill(0.5);
    for (let r = 0; r < H; r++) {
      let unknown = 0;
      let filled = 0;
      for (let c = 0; c < W; c++) {
        const v = propagated[r * W + c];
        if (v === UNKNOWN) unknown++;
        else if (v === FILLED) filled++;
      }
      if (unknown > 0) rowP[r] = (sum(this.puzzle.rowClues[r]) - filled) / unknown;
    }
    for (let c = 0; c < W; c++) {
      let unknown = 0;
      let filled = 0;
      for (let r = 0; r < H; r++) {
        const v = propagated[r * W + c];
        if (v === UNKNOWN) unknown++;
        else if (v === FILLED) filled++;
      }
      if (unknown > 0) colP[c] = (sum(this.puzzle.colClues[c]) - filled) / unknown;
    }

    const grid = new Int8Array(total);
    const rowCost = new Int32Array(H);
    const colCost = new Int32Array(W);
    const rowDelta = new Int16Array(total);
    const colDelta = new Int16Array(total);
    const deltaScratch = new Int16Array(Math.max(W, H));
    const scratch = this.lineScratch;
    const tabuUntil = new Int32Array(total);

    const recomputeRow = (r: number): void => {
      const base = r * W;
      for (let c = 0; c < W; c++) scratch[c] = grid[base + c];
      rowCost[r] = this.rowLines[r].costDeltas(scratch, deltaScratch);
      for (let c = 0; c < W; c++) rowDelta[base + c] = deltaScratch[c];
    };
    const recomputeCol = (c: number): void => {
      for (let r = 0; r < H; r++) scratch[r] = grid[r * W + c];
      colCost[c] = this.colLines[c].costDeltas(scratch, deltaScratch);
      for (let r = 0; r < H; r++) colDelta[r * W + c] = deltaScratch[r];
    };
    const recomputeAll = (): number => {
      let cost = 0;
      for (let r = 0; r < H; r++) {
        recomputeRow(r);
        cost += rowCost[r];
      }
      for (let c = 0; c < W; c++) {
        recomputeCol(c);
        cost += colCost[c];
      }
      return cost;
    };

    let bestAssignment: Int8Array | null = null;
    let bestCost = Number.POSITIVE_INFINITY;
    let step = 0;
    for (let restart = 0; ; restart++) {
      if (this.localSearchSteps >= this.maxLocalSearchSteps) break;
      if (
        restart > 0 &&
        Number.isFinite(localDeadline) &&
        performance.now() >= localDeadline
      )
        break;
      if (restart % 2 === 1 && bestAssignment !== null) {
        // Perturb the best assignment found so far.
        grid.set(bestAssignment);
        const flips = Math.max(8, Math.floor(freeCells.length * 0.03));
        for (let i = 0; i < flips; i++) {
          const idx = freeCells[Math.floor(random() * freeCells.length)];
          grid[idx] = 1 - grid[idx];
        }
      } else {
        for (let i = 0; i < total; i++) {
          if (fixed[i]) {
            grid[i] = propagated[i];
          } else {
            const r = Math.floor(i / W);
            const c = i % W;
            const p = Math.min(0.95, Math.max(0.05, (rowP[r] + colP[c]) / 2));
            grid[i] = random() < p ? FILLED : EMPTY;
          }
        }
      }
      tabuUntil.fill(0);
      let cost = recomputeAll();
      if (cost < bestCost) {
        bestCost = cost;
        bestAssignment = grid.slice();
      }
      if (cost === 0) return grid.slice();
      let sinceImprovement = 0;
      const stagnationLimit = 2500 + Math.floor(freeCells.length / 2);
      while (sinceImprovement < stagnationLimit) {
        step++;
        this.localSearchSteps++;
        if (
          this.localSearchSteps >= this.maxLocalSearchSteps ||
          ((step & 255) === 0 &&
            Number.isFinite(localDeadline) &&
            performance.now() >= localDeadline)
        ) {
          if (bestAssignment !== null) this.guide = bestAssignment;
          return null;
        }
        // Pick a violated line, weighted by its cost.
        let weightSum = 0;
        for (let r = 0; r < H; r++) weightSum += rowCost[r];
        for (let c = 0; c < W; c++) weightSum += colCost[c];
        if (weightSum === 0) return grid.slice();
        let pick = random() * weightSum;
        let lineId = -1;
        for (let r = 0; r < H && lineId < 0; r++) {
          pick -= rowCost[r];
          if (pick < 0) lineId = r;
        }
        for (let c = 0; c < W && lineId < 0; c++) {
          pick -= colCost[c];
          if (pick < 0) lineId = H + c;
        }
        if (lineId < 0) lineId = H + W - 1;
        const isRow = lineId < H;
        const lineIndex = isRow ? lineId : lineId - H;
        const lineLength = isRow ? W : H;
        const cellAt = (i: number): number =>
          isRow ? lineIndex * W + i : i * W + lineIndex;

        let chosen = -1;
        let chosenDelta = Number.POSITIVE_INFINITY;
        if (random() < 0.06) {
          // Noise move: random free cell in the violated line.
          for (let tries = 0; tries < 12 && chosen < 0; tries++) {
            const idx = cellAt(Math.floor(random() * lineLength));
            if (!fixed[idx]) chosen = idx;
          }
        }
        if (chosen < 0) {
          let ties = 0;
          for (let i = 0; i < lineLength; i++) {
            const idx = cellAt(i);
            if (fixed[idx]) continue;
            const delta = rowDelta[idx] + colDelta[idx];
            const tabu = tabuUntil[idx] > step && cost + delta >= bestCost;
            if (tabu) continue;
            if (delta < chosenDelta) {
              chosenDelta = delta;
              chosen = idx;
              ties = 1;
            } else if (delta === chosenDelta) {
              ties++;
              if (random() < 1 / ties) chosen = idx;
            }
          }
        }
        if (chosen < 0) break; // line fully fixed but violated: restart
        const delta = rowDelta[chosen] + colDelta[chosen];
        grid[chosen] = 1 - grid[chosen];
        cost += delta;
        tabuUntil[chosen] = step + 12 + Math.floor(random() * 24);
        recomputeRow(Math.floor(chosen / W));
        recomputeCol(chosen % W);
        if (cost === 0) return grid.slice();
        if (cost < bestCost) {
          bestCost = cost;
          bestAssignment = grid.slice();
          sinceImprovement = 0;
        } else {
          sinceImprovement++;
        }
      }
    }
    if (bestAssignment !== null) this.guide = bestAssignment;
    return null;
  }

  private search(
    grid: Int8Array,
    depth: number,
    unknownCount: number,
  ): Int8Array | null {
    // `grid` is propagation-closed on entry.
    if (unknownCount === 0) return grid;
    if (this.outOfTime() || this.nodes >= this.maxNodes) {
      if (this.nodes >= this.maxNodes) this.timedOut = true;
      return null;
    }
    let hint: BranchHint | null = null;
    if (this.probingEnabled) {
      const probed = this.probe(grid, depth, unknownCount);
      if (probed.contradiction) return null;
      hint = probed.hint;
      unknownCount = probed.unknownCount;
      if (unknownCount === 0) return grid;
      if (this.outOfTime()) return null;
    }
    let branchIndex: number;
    let firstValue: number;
    if (hint !== null && grid[hint.index] === UNKNOWN) {
      branchIndex = hint.index;
      firstValue = hint.firstValue;
    } else {
      const cands = this.candidates(grid, 1);
      if (cands.length === 0) return grid; // no unknowns (defensive)
      branchIndex = cands[0];
      firstValue = this.preferredValue(grid, branchIndex);
    }
    if (this.guide !== null) firstValue = this.guide[branchIndex];
    const W = this.width;
    const H = this.height;
    const r = Math.floor(branchIndex / W);
    const c = branchIndex % W;
    this.nodes++;
    for (let attempt = 0; attempt < 2; attempt++) {
      const value = attempt === 0 ? firstValue : 1 - firstValue;
      const child = grid.slice();
      child[branchIndex] = value;
      const changedCount = this.propagate(child, [r, H + c]);
      if (changedCount < 0) continue;
      const childUnknown = unknownCount - 1 - changedCount;
      this.recordBest(child, child.length - childUnknown);
      const solved = this.search(child, depth + 1, childUnknown);
      if (solved !== null) return solved;
      if (this.outOfTime()) return null;
    }
    return null;
  }

  private preferredValue(grid: Int8Array, index: number): number {
    const W = this.width;
    const H = this.height;
    const r = Math.floor(index / W);
    const c = index % W;
    let rowUnknown = 0;
    let rowFilled = 0;
    for (let cc = 0; cc < W; cc++) {
      const v = grid[r * W + cc];
      if (v === UNKNOWN) rowUnknown++;
      else if (v === FILLED) rowFilled++;
    }
    let colUnknown = 0;
    let colFilled = 0;
    for (let rr = 0; rr < H; rr++) {
      const v = grid[rr * W + c];
      if (v === UNKNOWN) colUnknown++;
      else if (v === FILLED) colFilled++;
    }
    const rowP =
      rowUnknown > 0 ? (sum(this.puzzle.rowClues[r]) - rowFilled) / rowUnknown : 0.5;
    const colP =
      colUnknown > 0 ? (sum(this.puzzle.colClues[c]) - colFilled) / colUnknown : 0.5;
    return rowP + colP >= 1 ? FILLED : EMPTY;
  }
}

function sum(values: number[]): number {
  let total = 0;
  for (const v of values) total += v;
  return total;
}

export function countKnown(grid: Int8Array): number {
  let n = 0;
  for (const v of grid) if (v !== UNKNOWN) n++;
  return n;
}

export function countUnknown(grid: Int8Array): number {
  let n = 0;
  for (const v of grid) if (v === UNKNOWN) n++;
  return n;
}

/** Clues of a fully-known grid, for verification. */
export function cluesOf(grid: Int8Array, width: number, height: number): Puzzle {
  const rowClues: number[][] = [];
  const colClues: number[][] = [];
  for (let r = 0; r < height; r++) {
    const clue: number[] = [];
    let run = 0;
    for (let c = 0; c < width; c++) {
      if (grid[r * width + c] === FILLED) run++;
      else if (run > 0) {
        clue.push(run);
        run = 0;
      }
    }
    if (run > 0) clue.push(run);
    rowClues.push(clue);
  }
  for (let c = 0; c < width; c++) {
    const clue: number[] = [];
    let run = 0;
    for (let r = 0; r < height; r++) {
      if (grid[r * width + c] === FILLED) run++;
      else if (run > 0) {
        clue.push(run);
        run = 0;
      }
    }
    if (run > 0) clue.push(run);
    colClues.push(clue);
  }
  return { width, height, rowClues, colClues };
}

/** True iff the grid is complete and exactly matches the puzzle clues. */
export function verifySolution(puzzle: Puzzle, grid: Int8Array): boolean {
  if (grid.length !== puzzle.width * puzzle.height) return false;
  for (const v of grid) if (v === UNKNOWN) return false;
  const actual = cluesOf(grid, puzzle.width, puzzle.height);
  return (
    cluesEqual(actual.rowClues, puzzle.rowClues) &&
    cluesEqual(actual.colClues, puzzle.colClues)
  );
}

function cluesEqual(a: number[][], b: number[][]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].length !== b[i].length) return false;
    for (let j = 0; j < a[i].length; j++) {
      if (a[i][j] !== b[i][j]) return false;
    }
  }
  return true;
}

export function solvePuzzle(puzzle: Puzzle, options: SolveOptions = {}): SolveResult {
  return new NonogramSolver(puzzle).solve(options);
}
