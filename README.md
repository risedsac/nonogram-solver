# Nonogram Solver

A competitive Nonogram solver in TypeScript for Node 22 (`node main.ts`).
No dependencies. Designed for a run that answers 10 puzzles (roughly
15–70 cells per side) inside a 60-second budget.

## Usage

```sh
node main.ts                      # discover puzzle.txt / puzzles/ / input/, else stdin
node main.ts puzzle.txt           # explicit file
node main.ts puzzles/ --out=solutions/
cat puzzle.txt | node main.ts     # stdin
node main.ts --time-ms=55000      # total budget across all puzzles (default)
```

Output grids use `#` for filled and `.` for empty, one row per line,
blank-line separated on stdout (or `<name>.solution.txt` files with
`--out`). Progress logs go to stderr. If a puzzle cannot be finished inside
its share of the budget, the best partial grid found is emitted with `?`
for undecided cells (`--unknown=<char>` to change) instead of hanging.
The total budget is split across puzzles in proportion to grid area, and
unused time rolls over to later puzzles.

## Input format (assumed — see uncertainty note)

```text
<width> <height>
<height row-clue lines, top to bottom>
<width column-clue lines, left to right>
```

Each clue line lists block lengths separated by whitespace or commas;
`0`, `-`, `[]`, or a blank line means no blocks (a trailing empty clue
must be written as `0`/`-`, since trailing blank lines are ambiguous).
Count-prefixed clue lines (`<k> <block1> ... <blockk>`), JSON
(`{width, height, rowClues, colClues}`), section headers, and multiple
concatenated puzzles per file are also accepted. Input discovery checks
explicit paths, `$NONOGRAM_INPUT` (and similar env vars), then
`puzzle.txt`, `puzzles/`, `input/`, `instances/`, `data/`, `bot/...`,
`/bot/...`, and finally stdin.

> **IO uncertainty:** the exact contest file layout / IO contract was not
> confirmed when this was written. The layouts above are defensive guesses,
> **not** a claim about the contest kit. The single adaptation point is
> `src/io.ts` (`parsePuzzleTexts`, `discoverInputFiles`, `formatGrid`)
> plus the output wiring in `main.ts`; the solver core in `src/solver.ts`
> is independent of IO and should not need changes once the real contract
> is known.

## Algorithm

- **Exact line propagation.** Each clue line is compiled to an automaton
  over (block index, current run length). A forward/backward DP computes,
  for every cell, the values occurring in at least one completion
  consistent with the known cells (generalized arc consistency). Singleton
  cells are forced; empty value sets are contradictions. Propagation runs
  to a fixed point with a dirty-line queue.
- **Probing / lookahead.** Candidate cells (tight lines, balanced fill
  probability, known neighbours) are tried with both values. A
  contradiction forces the other value; cells forced identically under
  both values are applied unconditionally (common consequences). Probing
  depth adapts to search depth and remaining unknowns, and its results
  double as strong-branching scores.
- **Search.** Depth-first branching on the most informative probed cell,
  with value ordering from probing cuts, row/column fill probabilities,
  and (when available) a local-search guide assignment.
- **Local search.** Sparse random puzzles barely propagate, so when
  propagation decides under 2% of the grid, a min-conflicts phase runs
  first: line cost is the minimum flips to a clue-matching pattern
  (min-plus DP giving every cell's flip delta in one pass), with tabu,
  noise moves, restarts, and perturbation of the best assignment. Its best
  assignment then guides exact-search value ordering.
- **Time budgeting.** Every phase respects a deadline; on timeout the
  most-decided partial grid seen is returned as best effort. Output is
  deterministic whenever solving finishes inside the budget (seeded
  tie-breaking only; no unseeded randomness).

## Tests and benchmarks

```sh
node --test tests/solver.test.ts   # 11 tests
node scripts/benchmark.ts blob 3000 6000   # structured planted grids
node scripts/benchmark.ts 0.6 1000 6000    # Bernoulli planted grids, density 0.6
node scripts/benchmark.ts 0.55 1000 6000
node scripts/benchmark.ts 0.5 1000 6000
```

The benchmark set mirrors the described contest shape: 2 puzzles each at
~15–25, 20–30, and 40–50 per side, plus 4 at 60–70 per side, generated
from planted grids; every returned solution is verified against the
clues. Observed on the development machine (6 s cap per puzzle):

| Planted grids | Solved | Total time |
| --- | --- | --- |
| Structured blobs | 10/10 | ~0.19 s |
| Bernoulli density 0.65 | 10/10 | ~0.29 s |
| Bernoulli density 0.60 | 10/10 | ~0.57 s |
| Bernoulli density 0.55 | 6/10 (the four 60–70 puzzles time out) | ~24.5 s |
| Bernoulli density 0.50 | 4/10 (40+ puzzles time out) | ~46 s at cap |

Honest limitation: large (60–70) independent-Bernoulli planted grids at
density ≲0.55 barely propagate (under 1% of cells forced) and remain
unsolved within a per-puzzle budget of a few seconds; the solver returns
its best partial grid for those. Denser or picture-like grids — where line
solving decides a substantial share — solve in well under a second each.

## Layout

- `main.ts` — CLI entry point, budget allocation, output.
- `src/solver.ts` — solver core (line automaton, propagation, probing,
  local search, DFS, verification). No IO.
- `src/io.ts` — parsing, input discovery, grid formatting (adaptation
  point for the real contest contract).
- `tests/solver.test.ts` — brute-force checks of the line DP and flip
  deltas, solver tests across sizes/densities, IO parsing tests.
- `scripts/benchmark.ts`, `scripts/synthetic.ts` — planted-grid benchmark
  and deterministic generators.

## License

MIT — see `LICENSE`.
