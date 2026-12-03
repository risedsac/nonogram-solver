// Weighted line placements for search heuristics. Known cells are hard
// constraints. Each feasible placement weighs the product of its filled
// cells' odds; the product of all cells' empty weights cancels.
export class LineBeliefs {
  private readonly starts: number[];
  private readonly slack: number;
  private readonly forward: Float64Array;
  private readonly blockWeight: Float64Array;
  private readonly oddsPrefix: Float64Array;
  private readonly previousEmpty: Int32Array;
  private readonly nextEmpty: Int32Array;
  private readonly lower: Int32Array;
  private readonly upper: Int32Array;
  private readonly differences: Float64Array;
  private readonly clue: number[];
  private readonly length: number;

  constructor(clue: number[], length: number) {
    this.clue = clue;
    this.length = length;
    this.starts = [];
    let start = 0;
    for (const size of clue) {
      this.starts.push(start);
      start += size + 1;
    }
    this.slack = length + 1 - start;
    const cells = Math.max(0, (this.slack + 1) * clue.length);
    this.forward = new Float64Array(cells);
    this.blockWeight = new Float64Array(cells);
    this.oddsPrefix = new Float64Array(length + 1);
    this.previousEmpty = new Int32Array(length + 1);
    this.nextEmpty = new Int32Array(length + 1);
    this.lower = new Int32Array(clue.length);
    this.upper = new Int32Array(clue.length);
    this.differences = new Float64Array(length + 1);
  }

  marginals(line: Int8Array, odds: Float64Array, filled: Float64Array): void {
    const clue = this.clue;
    const n = this.length;
    const stride = this.slack + 1;
    if (clue.length === 0) {
      filled.fill(0, 0, n);
      return;
    }
    const weights = this.oddsPrefix;
    const previousEmpty = this.previousEmpty;
    const nextEmpty = this.nextEmpty;
    weights[0] = 1;
    previousEmpty[0] = -1;
    nextEmpty[n] = n;
    for (let i = 0; i < n; i++) {
      weights[i + 1] = weights[i] * (line[i] < 0 ? odds[i] : 1);
      previousEmpty[i + 1] = line[i] === 0 ? i : previousEmpty[i];
    }
    for (let i = n - 1; i >= 0; i--) {
      nextEmpty[i] = line[i] === 0 ? i : nextEmpty[i + 1];
    }
    // Greedily place blocks from both ends, respecting known empty cells.
    // Any valid start falls between these bounds, even with known fills.
    const lower = this.lower;
    const upper = this.upper;
    let start = 0;
    for (let block = 0; block < clue.length; block++) {
      const len = clue[block];
      while (start + len <= n && previousEmpty[start + len] >= start) {
        start = previousEmpty[start + len] + 1;
      }
      if (start + len > n) {
        filled.fill(0.5, 0, n);
        return;
      }
      lower[block] = start - this.starts[block];
      start += len + 1;
    }
    let end = n;
    for (let block = clue.length - 1; block >= 0; block--) {
      const len = clue[block];
      while (nextEmpty[end - len] < end) end = nextEmpty[end - len];
      upper[block] = end - len - this.starts[block];
      end -= len + 1;
    }
    const fwd = this.forward;
    const blockWeight = this.blockWeight;
    for (let block = 0; block < clue.length; block++) {
      const len = clue[block];
      const base = block * stride;
      const first = block === 0;
      let prefix = first ? 1 : 0;
      const previousUpper = first ? -1 : upper[block - 1];
      let j = first ? 0 : lower[block - 1];
      for (let start = this.starts[block] + j; j <= upper[block]; j++, start++) {
        if (start > 0 && line[start - 1] === 1) prefix = 0;
        else if (j <= previousUpper) prefix += fwd[base - stride + j];
        if (j < lower[block]) continue;
        const end = start + len;
        const weight = previousEmpty[end] < start ? weights[end] / weights[start] : 0;
        blockWeight[base + j] = weight;
        fwd[base + j] = prefix * weight;
      }
    }
    // Emit each block's weight into a difference array. Backward weights
    // can reuse forward storage for blocks whose marginals are finished.
    const diff = this.differences;
    diff.fill(0);
    let total = 0;
    for (let block = clue.length - 1; block >= 0; block--) {
      const len = clue[block];
      const base = block * stride;
      const last = block === clue.length - 1;
      let suffix = last ? 1 : 0;
      const nextLower = last ? stride : lower[block + 1];
      let j = last ? stride - 1 : upper[block + 1];
      for (let start = this.starts[block] + j; j >= lower[block]; j--, start--) {
        const end = start + len;
        if (end < n && line[end] === 1) suffix = 0;
        else if (j >= nextLower) suffix += fwd[base + stride + j];
        if (j > upper[block]) continue;
        const weight = fwd[base + j] * suffix;
        fwd[base + j] = blockWeight[base + j] * suffix;
        diff[start] += weight;
        diff[end] -= weight;
        if (last) total += weight;
      }
    }
    let running = 0;
    for (let i = 0; i < n; i++) {
      running += diff[i];
      filled[i] = total > 0 ? Math.max(0, Math.min(1, running / total)) : 0.5;
    }
  }
}

/** Alternates weighted row and column marginals. Messages affect search
 * order only; every deduction still comes from exact propagation. */
export class GridBeliefs {
  private readonly rows: LineBeliefs[];
  private readonly cols: LineBeliefs[];
  private readonly rowOdds: Float64Array;
  private readonly colOdds: Float64Array;
  private readonly line: Int8Array;
  private readonly incoming: Float64Array;
  private readonly filled: Float64Array;

  private readonly width: number;
  private readonly height: number;
  private readonly maxOdds: number;

  constructor(rowClues: number[][], colClues: number[][], width: number, height: number, maxOdds = 24) {
    this.width = width;
    this.height = height;
    this.maxOdds = maxOdds;
    this.rows = rowClues.map(clue => new LineBeliefs(clue, width));
    this.cols = colClues.map(clue => new LineBeliefs(clue, height));
    this.rowOdds = new Float64Array(width * height).fill(1);
    this.colOdds = new Float64Array(width * height).fill(1);
    const size = Math.max(width, height);
    this.line = new Int8Array(size);
    this.incoming = new Float64Array(size);
    this.filled = new Float64Array(size);
  }

  sweep(grid: Int8Array, unknown: Int32Array, columnsFirst = false): void {
    if (columnsFirst) {
      this.updateColumns(grid, unknown);
      this.updateRows(grid, unknown);
    } else {
      this.updateRows(grid, unknown);
      this.updateColumns(grid, unknown);
    }
  }

  private updateRows(grid: Int8Array, unknown: Int32Array): void {
    for (let r = 0; r < this.height; r++) {
      if (unknown[r] === 0) continue;
      this.update(grid, this.rows[r], r * this.width, 1, this.width, this.colOdds, this.rowOdds);
    }
  }

  private updateColumns(grid: Int8Array, unknown: Int32Array): void {
    for (let c = 0; c < this.width; c++) {
      if (unknown[this.height + c] === 0) continue;
      this.update(grid, this.cols[c], c, this.width, this.height, this.rowOdds, this.colOdds);
    }
  }

  odds(index: number): number {
    return this.rowOdds[index] * this.colOdds[index];
  }

  private update(
    grid: Int8Array, clue: LineBeliefs, start: number, step: number, length: number,
    source: Float64Array, target: Float64Array,
  ): void {
    for (let i = 0, index = start; i < length; i++, index += step) {
      this.line[i] = grid[index];
      this.incoming[i] = source[index];
    }
    clue.marginals(this.line, this.incoming, this.filled);
    for (let i = 0, index = start; i < length; i++, index += step) {
      if (grid[index] >= 0) continue;
      const p = this.filled[i];
      // Remove this cell's incoming odds to get the line's own message.
      // Damping and capped odds limit oscillation on the grid's cycles.
      const message = (p / (1 - p)) / this.incoming[i];
      target[index] = Math.sqrt(target[index] * Math.max(1 / this.maxOdds, Math.min(this.maxOdds, message)));
    }
  }
}
