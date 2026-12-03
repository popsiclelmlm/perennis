import type { Neighbor } from '@perennis/storage';

/** Personalized PageRank on a bounded, authorized neighborhood. */
export function diffuseGraph(seeds: readonly number[], neighbors: (seq: number) => readonly Neighbor[],
  admit: (seq: number) => boolean, limits: { nodes: number; stop(): boolean }): {
    scores: Map<number, number>; counterevidence: Set<number>; nodes: number; limited: boolean;
  } {
  const roots = [...new Set(seeds)].slice(0, limits.nodes);
  const visited = new Set(roots);
  const rejected = new Set<number>();
  const graph = new Map<number, Neighbor[]>();
  const counterevidence = new Set<number>();
  let frontier = roots;
  let limited = roots.length < new Set(seeds).size;
  for (let hop = 0; hop < 3 && frontier.length && !limits.stop(); hop++) {
    const next: number[] = [];
    for (const seq of frontier) {
      if (limits.stop()) break;
      const edges: Neighbor[] = [];
      for (const neighbor of neighbors(seq)) {
        if (limits.stop()) break;
        if (rejected.has(neighbor.seq)) continue;
        if (!visited.has(neighbor.seq)) {
          if (visited.size >= limits.nodes) { limited = true; continue; }
          if (!admit(neighbor.seq)) { rejected.add(neighbor.seq); continue; }
          visited.add(neighbor.seq);
          next.push(neighbor.seq);
        }
        if (neighbor.kind === 'contradicts') counterevidence.add(neighbor.seq);
        edges.push(neighbor);
      }
      graph.set(seq, edges);
    }
    frontier = next;
  }
  let scores = new Map(roots.map((seq) => [seq, 1 / roots.length]));
  const lambda = 0.65;
  for (let step = 0; step < 3 && !limits.stop(); step++) {
    const next = new Map(roots.map((seq) => [seq, (1 - lambda) / roots.length]));
    let dangling = 0;
    for (const [seq, score] of scores) {
      const edges = graph.get(seq) ?? [];
      const total = edges.reduce((sum, edge) => sum + edge.weight, 0);
      if (!total) dangling += lambda * score;
      else for (const edge of edges) next.set(edge.seq, (next.get(edge.seq) ?? 0) + lambda * score * edge.weight / total);
    }
    for (const root of roots) next.set(root, next.get(root)! + dangling / roots.length);
    scores = next;
  }
  return { scores, counterevidence, nodes: visited.size, limited };
}
