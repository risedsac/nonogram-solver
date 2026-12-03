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
  Two-word automata keep their active states in local variables, and
  fully assigned lines use a single walk through their automaton.
- **Branch ordering.** The search alternates weighted row and column
  marginals. A dynamic program sums compatible placements of each block.
  The resulting probabilities and recent conflict activity select the
  next cell and its preferred value. Known empty cells bound the starts
  considered for each block. Only exact constraints force cells.
- **Conflict learning.** The solver tracks assignments and their causes
  on a trail. When a line contradicts the clues, it drops redundant
  premises, resolves the remaining causes into a learned clause, and
  backjumps to the level where that clause forces an assignment. Two
  watched literals limit the clauses checked after each assignment. Some
  retries also remove literals whose line reasons follow from earlier
  assignments in the learned clause.
- **Contest budget.** Every puzzle gets a size-based work cap on the first
  pass. Two passes with different branch orders retry unfinished puzzles,
  followed by extra passes for the three and then two closest to a full
  grid. The remaining puzzles share up to 2,000,000 units of line work,
  76,000,000 units of clause work, 9,200 belief sweeps, and 100,000
  decisions. The fallback budget scales down for batches above 44,000
  cells combined. Fallbacks vary belief weighting and conflict
  activity, reuse the best partial grid to guide guesses, or restart from
  the root while retaining learned clauses. The contest path uses no
  clock reads or random draws.

The explicit-file CLI uses the original probing and DFS solver with the
same bitset line propagation and its optional wall-clock limit.

## Tests and benchmarks

```sh
npm test
node scripts/benchmark.ts 0.51 1000 contest
node scripts/benchmark.ts 0.55 6767 contest
node scripts/benchmark.ts blob 3000 6000
taskset -c 0 node scripts/contest-suite.ts
```

The `contest` benchmark uses the same batch solver as `node main.ts`
and verifies solutions against the clues. `contest-suite.ts` compares the
same planted inputs in batches of ten, verifies the formatted grids, and
prints their SHA-256 hashes. Use `round1`, `near-half`, `large`, or `stress`
to select groups. The baseline is the Round 1 working tree. Timings below
use Node 26.13.1 pinned to one logical CPU on an Intel Core i7-11850H.

| Suite | Baseline solved | Round 2 solved | Baseline worst batch | Round 2 worst batch |
| --- | ---: | ---: | ---: | ---: |
| Round 1 mix, density 0.50–0.55 | 108/110 | 110/110 | 2.04 s | 2.93 s |
| Mixed sizes, density 0.49–0.51 | 268/300 | 285/300 | 4.89 s | 19.78 s |
| All 60–70 per side, density 0.49–0.51 | 44/60 | 48/60 | 9.70 s | 27.06 s |
| All 60–70 per side, density 0.46–0.48 | 3/40 | 4/40 | 17.81 s | 30.13 s |
| **Total** | **423/510** | **447/510** | | |

For the 120 puzzles with both sides at least 60 in the mixed 0.49–0.51
suite, the solved count rose from 90 to 105. Two additional batches of ten
70×70 puzzles (base seed 69161, seed stride 7919) took 23.65 s at density
0.49 and 34.95 s at density 0.46. They solved 4/10 and 0/10, respectively.
All 110 Round 2 grids in the Round 1 suite produced identical hashes on
rerun. Actual contest timing depends on the sandbox CPU and Node version.

## Layout

- `main.ts` — contest and CLI entry points.
- `src/contest.ts` — deterministic work allocation across the batch.
- `src/learning.ts`, `src/beliefs.ts` — contest search and branch ordering.
- `src/solver.ts` — exact line automaton, CLI solver, clue verification.
- `src/io.ts` — puzzle parsing, CLI input discovery, grid formatting.
- `tests/solver.test.ts` — line propagation, solver, and IO tests.
- `scripts/benchmark.ts`, `scripts/synthetic.ts` — benchmark and planted grids.
- `scripts/contest-suite.ts` — larger deterministic batches and output hashes.

## License

MIT — see `LICENSE`.
