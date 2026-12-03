// Deterministic synthetic planted-grid puzzle generation for tests/benchmarks.
import { cluesOf, type Puzzle } from "../src/solver.ts";

/** Small deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PlantedPuzzle {
  puzzle: Puzzle;
  solution: Int8Array;
}

export function plantedPuzzle(
  width: number,
  height: number,
  density: number,
  seed: number,
): PlantedPuzzle {
  const random = rng(seed);
  const solution = new Int8Array(width * height);
  for (let i = 0; i < solution.length; i++) {
    solution[i] = random() < density ? 1 : 0;
  }
  return { puzzle: cluesOf(solution, width, height), solution };
}

/**
 * Picture-like planted grid: overlapping random rectangles/ellipses.
 * Runs are longer than Bernoulli noise, so line propagation decides much
 * more of the grid (closer to a drawn picture than to static).
 */
export function blobPuzzle(
  width: number,
  height: number,
  seed: number,
): PlantedPuzzle {
  const random = rng(seed);
  const solution = new Int8Array(width * height);
  const shapes = Math.max(6, Math.floor((width * height) / 220));
  for (let s = 0; s < shapes; s++) {
    const cx = random() * width;
    const cy = random() * height;
    const rx = 2 + random() * width * 0.16;
    const ry = 2 + random() * height * 0.16;
    const ellipse = random() < 0.6;
    for (let r = 0; r < height; r++) {
      for (let c = 0; c < width; c++) {
        const dx = (c - cx) / rx;
        const dy = (r - cy) / ry;
        const inside = ellipse
          ? dx * dx + dy * dy <= 1
          : Math.abs(dx) <= 1 && Math.abs(dy) <= 1;
        if (inside) solution[r * width + c] = 1;
      }
    }
  }
  return { puzzle: cluesOf(solution, width, height), solution };
}
