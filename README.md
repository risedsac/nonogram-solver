# Nonogram Solver

A competitive Nonogram solver in TypeScript for Node 22 (`node main.ts`).
No dependencies. Designed for a run that answers 10 puzzles (roughly
15–70 cells per side) inside a 60-second budget.

## Usage

Contest mode (no arguments, as make.fun runs it: `node /bot/main.ts`):

```sh
node main.ts   # reads /input/<id>/puzzle.txt, writes /output/<id>/solution.txt
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts  # local run
```

Each instance directory under the input root (sorted) is answered with a
`solution.txt` of `#`/`.` rows (undecided cells become `.`), creating
output directories as needed. Solving is budgeted by deterministic work
caps on line work, clause processing, belief sweeps, and decisions.
Repeated runs produce byte-identical files. A best-effort grid is written
for every instance and the exit code is 0 even if a puzzle is unfinished.

CLI mode (arguments given) is for local experimentation:

```sh
node main.ts puzzle.txt           # explicit file
node main.ts puzzles/ --out=solutions/
cat puzzle.txt | node main.ts -   # stdin
node main.ts --time-ms=55000 puzzle.txt  # wall-clock budget (CLI only)
```

## Input format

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
concatenated puzzles per file are also accepted in CLI mode.

## Algorithm

- **Exact propagation.** Bitsets represent the reachable states of each
  line's clue automaton. Forward and backward passes check feasibility
  and identify forced cells. Only affected rows and columns are queued.
- **Branch ordering.** The search alternates weighted row and column
  marginals. A dynamic program sums compatible placements of each block.
  The resulting probabilities and recent conflict activity select the
  next cell and its preferred value. Only exact constraints force cells.
- **Conflict learning.** The solver tracks assignments and their causes
  on a trail. When a line contradicts the clues, it drops redundant
  premises, resolves the remaining causes into a learned clause, and
  backjumps to the level where that clause forces an assignment. Two
  watched literals limit the clauses checked after each assignment.
- **Contest budget.** Every puzzle gets a size-based work cap on the first
  pass. Two passes with different branch orders retry unfinished puzzles.
  The final passes spend additional work on at most three and then two
  puzzles, ranked by how much of the grid the solver could consistently
  assign. For the ten-puzzle contest mix, the combined caps are 1,266,000
  units of line work, 12,150 belief sweeps, and 102,400 decisions. The
  contest path uses no clock reads or random draws.

The explicit-file CLI uses the original probing and DFS solver with the
same bitset line propagation and its optional wall-clock limit.

## Tests and benchmarks

```sh
npm test
node scripts/benchmark.ts 0.51 1000 contest
node scripts/benchmark.ts 0.55 6767 contest
node scripts/benchmark.ts blob 3000 6000
```

The `contest` benchmark uses the same batch solver as `node main.ts`
and verifies every completed solution against the clues. The table
compares the no-argument contest entry point before and after the change
on identical planted grids, using Node 26.13.1 pinned to one logical CPU
on an Intel Core i7-11850H. Each set has ten puzzles, including four with
60–70 cells per side. The baseline is commit `33c898e`.

| Density | Base seeds | Baseline solved | Current solved | Baseline large | Current large |
| --- | --- | ---: | ---: | ---: | ---: |
| 0.50 | 1000, 2026 | 7/20 | 18/20 | 0/8 | 6/8 |
| 0.51 | 1000, 2718, 73021 | 12/30 | 30/30 | 0/12 | 12/12 |
| 0.53 | 1000, 31415, 104729 | 13/30 | 30/30 | 0/12 | 12/12 |
| 0.55 | 1000, 6767, 196613 | 17/30 | 30/30 | 0/12 | 12/12 |
| **Total** | | **49/110** | **108/110** | **0/44** | **42/44** |

Elapsed time per ten-puzzle set went from 8.7–11.9 s to 0.4–3.0 s.
On 12 additional 0.51-density sets, 119/120 puzzles solved, including
47/48 large puzzles. All 110 output files in the comparison matched
byte-for-byte on a rerun. Three single-core stress sets with more
failures and retries took 9.5–10.4 s. Actual contest timing depends on the
sandbox CPU and Node version.

## Layout

- `main.ts` — contest and CLI entry points.
- `src/contest.ts` — deterministic work allocation across the batch.
- `src/learning.ts`, `src/beliefs.ts` — contest search and branch ordering.
- `src/solver.ts` — exact line automaton, CLI solver, clue verification.
- `src/io.ts` — puzzle parsing, CLI input discovery, grid formatting.
- `tests/solver.test.ts` — line propagation, solver, and IO tests.
- `scripts/benchmark.ts`, `scripts/synthetic.ts` — benchmark and planted grids.

## License

MIT — see `LICENSE`.
