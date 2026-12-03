import type { EmbeddingProfile } from '@perennis/protocol';

export function prepareVector(input: ArrayLike<number>, profile: EmbeddingProfile): Float32Array {
  if (!input || input.length !== profile.dimension) throw new Error('Embedding dimension mismatch');
  const vector = new Float32Array(profile.dimension);
  for (let i = 0; i < vector.length; i++) {
    const value = input[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Embedding contains invalid coordinates');
    vector[i] = value;
    if (!Number.isFinite(vector[i])) throw new Error('Embedding exceeds the Float32 range');
  }
  if (profile.metric === 'cosine') {
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    if (!norm) throw new Error('Cosine embedding cannot be the zero vector');
    for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  }
  return vector;
}

export function vectorScore(left: Float32Array, right: Float32Array, metric: EmbeddingProfile['metric']): number {
  let score = 0;
  if (metric === 'cosine') {
    for (let i = 0; i < left.length; i++) score += left[i] * right[i];
    return Math.max(-1, Math.min(1, score));
  }
  for (let i = 0; i < left.length; i++) score += (left[i] - right[i]) ** 2;
  return 1 / (1 + score);
}

export function encodeVector(vector: Float32Array): Buffer {
  const bytes = Buffer.allocUnsafe(vector.length * 4);
  for (let i = 0; i < vector.length; i++) bytes.writeFloatLE(vector[i], i * 4);
  return bytes;
}

export function decodeVector(bytes: Uint8Array, dimension: number): Float32Array {
  if (bytes.byteLength !== dimension * 4) throw new Error('Invalid index vector size');
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Float32Array.from({ length: dimension }, (_value, i) => data.getFloat32(i * 4, true));
}

export function centroid(sum: Float64Array, count: number, profile: EmbeddingProfile, fallback: Float32Array): Float32Array {
  if (count === 0 || (profile.metric === 'cosine' && sum.every((value) => value === 0))) return fallback;
  return prepareVector(sum.map((value) => value / count), profile);
}

export function nearest(vector: Float32Array, centers: readonly Float32Array[], metric: EmbeddingProfile['metric']): number {
  let best = 0;
  let score = -Infinity;
  for (const [index, center] of centers.entries()) {
    const similarity = vectorScore(vector, center, metric);
    if (similarity > score) { score = similarity; best = index; }
  }
  return best;
}

export function trainCells(points: Float32Array[], profile: EmbeddingProfile): Float32Array[] {
  const k = Math.min(8, Math.max(1, Math.ceil(points.length / 8)));
  const centers = [points[0]];
  while (centers.length < k) {
    let selected = points[0];
    let farthest = Infinity;
    for (const point of points) {
      const best = Math.max(...centers.map((center) => vectorScore(point, center, profile.metric)));
      if (best < farthest) { selected = point; farthest = best; }
    }
    if (farthest >= 1 - 1e-7) break;
    centers.push(selected);
  }
  for (let round = 0; round < 4; round++) {
    const totals = centers.map(() => new Float64Array(profile.dimension));
    const counts = centers.map(() => 0);
    for (const point of points) {
      const cell = nearest(point, centers, profile.metric);
      counts[cell]++;
      for (let i = 0; i < point.length; i++) totals[cell][i] += point[i];
    }
    for (let cell = 0; cell < centers.length; cell++) centers[cell] = centroid(totals[cell], counts[cell], profile, centers[cell]);
  }
  return centers;
}
