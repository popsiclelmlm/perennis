import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readSync, writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

export interface FrameLocation {
  segment_id: string;
  frame_offset: number;
  frame_length: number;
  bytes: number;
}

const magic = Buffer.from('PER1');
const headerBytes = 12;
const maxEvidenceBytes = 64 * 1024 * 1024;
export const segmentLimit = 64 * 1024 * 1024;
export const segmentName = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.seg$/;

export function fileForSegment(root: string, id: string): string {
  const name = `${id}.seg`;
  if (!segmentName.test(name)) throw new Error('Invalid archive segment ID');
  return join(root, name);
}

export function checkArchiveDirectory(root: string): boolean {
  const entry = lstatSync(root, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new Error('Archive path must be a real directory');
  return entry !== undefined;
}

export function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function frameFor(body: Buffer): Buffer {
  if (body.length > maxEvidenceBytes) throw new RangeError('Evidence exceeds the segment frame limit');
  const compressed = deflateRawSync(body);
  const header = Buffer.alloc(headerBytes);
  magic.copy(header);
  header.writeUInt32BE(body.length, 4);
  header.writeUInt32BE(compressed.length, 8);
  return Buffer.concat([header, compressed]);
}

export function createSegment(root: string): string {
  if (!checkArchiveDirectory(root) && mkdirSync(root, { recursive: true, mode: 0o700 }) !== undefined) syncDirectory(dirname(root));
  const id = randomUUID();
  const fd = openSync(fileForSegment(root, id), 'wx', 0o600);
  closeSync(fd);
  syncDirectory(root);
  return id;
}

export function truncateTail(path: string, committedBytes: number): void {
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const size = fstatSync(fd).size;
    if (size < committedBytes) throw new Error('Archive segment is shorter than its committed length');
    if (size > committedBytes) {
      ftruncateSync(fd, committedBytes);
      fsyncSync(fd);
    }
  } finally { closeSync(fd); }
}

export function writeFrame(root: string, id: string, offset: number, frame: Buffer): void {
  checkArchiveDirectory(root);
  const fd = openSync(fileForSegment(root, id), constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const size = fstatSync(fd).size;
    if (size < offset) throw new Error('Archive segment is shorter than its committed length');
    if (size > offset) ftruncateSync(fd, offset);
    for (let written = 0; written < frame.length;) {
      written += writeSync(fd, frame, written, frame.length - written, offset + written);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function readFrame(root: string, location: FrameLocation): Buffer {
  checkArchiveDirectory(root);
  const { segment_id, frame_offset, frame_length, bytes } = location;
  if (bytes < 0 || bytes > maxEvidenceBytes || frame_length < headerBytes || frame_length > maxEvidenceBytes + 65_536) {
    throw new Error('Invalid archive frame length');
  }
  const fd = openSync(fileForSegment(root, segment_id), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (frame_offset < 0 || frame_offset + frame_length > fstatSync(fd).size) throw new Error('Truncated archive frame');
    const frame = Buffer.alloc(frame_length);
    for (let read = 0; read < frame.length;) {
      const size = readSync(fd, frame, read, frame.length - read, frame_offset + read);
      if (!size) throw new Error('Truncated archive frame');
      read += size;
    }
    if (!frame.subarray(0, 4).equals(magic) || frame.readUInt32BE(4) !== bytes || frame.readUInt32BE(8) !== frame_length - headerBytes) {
      throw new Error('Invalid archive frame');
    }
    const body = inflateRawSync(frame.subarray(headerBytes), { maxOutputLength: Math.max(1, bytes) });
    if (body.length !== bytes) throw new Error('Invalid archive frame size');
    return body;
  } finally {
    closeSync(fd);
  }
}
