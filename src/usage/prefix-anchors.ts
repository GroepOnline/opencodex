import type { FileHandle } from "node:fs/promises";

export const USAGE_READ_CHUNK_BYTES = 512 * 1024;
export const USAGE_PREFIX_ANCHOR_BYTES = 4 * 1024;

export interface PrefixAnchors {
  headAnchor: Buffer;
  tailAnchor: Buffer;
}

export async function readRangeAsync(
  handle: FileHandle,
  length: number,
  position: number,
): Promise<Buffer | null> {
  if (length <= 0) return Buffer.alloc(0);
  const output = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const toRead = Math.min(USAGE_READ_CHUNK_BYTES, length - offset);
    const { bytesRead } = await handle.read(
      output,
      offset,
      toRead,
      position + offset,
    );
    if (bytesRead === 0) return null;
    offset += bytesRead;
  }
  return output;
}

/** Copy bounded head and tail anchor slices so watermarks never retain full file buffers. */
export function extractPrefixAnchors(completeBytes: Buffer): PrefixAnchors {
  const len = completeBytes.length;
  const headLen = Math.min(len, USAGE_PREFIX_ANCHOR_BYTES);
  const tailStart = Math.max(0, len - USAGE_PREFIX_ANCHOR_BYTES);
  return {
    headAnchor: Buffer.from(completeBytes.subarray(0, headLen)),
    tailAnchor: Buffer.from(completeBytes.subarray(tailStart, len)),
  };
}

/** Advance head and tail anchors in O(1) memory/time after appending `completeSlice`. */
export function advancePrefixAnchors(
  prevHead: Buffer,
  prevTail: Buffer,
  prevOffset: number,
  completeSlice: Buffer,
): PrefixAnchors {
  let headAnchor: Buffer;
  if (prevOffset >= USAGE_PREFIX_ANCHOR_BYTES) {
    headAnchor = prevHead;
  } else {
    const missing = USAGE_PREFIX_ANCHOR_BYTES - prevHead.length;
    const take = Math.min(missing, completeSlice.length);
    headAnchor =
      prevHead.length === 0
        ? Buffer.from(completeSlice.subarray(0, take))
        : Buffer.concat([prevHead, completeSlice.subarray(0, take)]);
  }

  let tailAnchor: Buffer;
  if (completeSlice.length >= USAGE_PREFIX_ANCHOR_BYTES) {
    tailAnchor = Buffer.from(
      completeSlice.subarray(completeSlice.length - USAGE_PREFIX_ANCHOR_BYTES),
    );
  } else {
    const keepFromPrev = Math.min(
      prevTail.length,
      USAGE_PREFIX_ANCHOR_BYTES - completeSlice.length,
    );
    tailAnchor =
      keepFromPrev === 0
        ? Buffer.from(completeSlice)
        : Buffer.concat([
            prevTail.subarray(prevTail.length - keepFromPrev),
            completeSlice,
          ]);
  }

  return { headAnchor, tailAnchor };
}

/**
 * Verify that the consumed prefix `[0..offset)` still matches the bounded head and
 * tail anchors, reading at most `2 * USAGE_PREFIX_ANCHOR_BYTES` (8 KiB) from disk.
 */
export async function verifyPrefixAnchorsAsync(
  handle: FileHandle,
  offset: number,
  headAnchor: Buffer,
  tailAnchor: Buffer,
): Promise<{ matched: boolean; bytesRead: number }> {
  if (offset <= 0) {
    return {
      matched: headAnchor.length === 0 && tailAnchor.length === 0,
      bytesRead: 0,
    };
  }
  if (offset <= USAGE_PREFIX_ANCHOR_BYTES * 2) {
    const prefix = await readRangeAsync(handle, offset, 0);
    if (prefix === null) return { matched: false, bytesRead: 0 };
    const headLen = Math.min(offset, USAGE_PREFIX_ANCHOR_BYTES);
    const tailStart = Math.max(0, offset - USAGE_PREFIX_ANCHOR_BYTES);
    return {
      matched:
        prefix.subarray(0, headLen).equals(headAnchor) &&
        prefix.subarray(tailStart, offset).equals(tailAnchor),
      bytesRead: prefix.length,
    };
  }

  const head = await readRangeAsync(handle, USAGE_PREFIX_ANCHOR_BYTES, 0);
  if (head === null) return { matched: false, bytesRead: 0 };
  if (!head.equals(headAnchor)) {
    return { matched: false, bytesRead: head.length };
  }

  const tail = await readRangeAsync(
    handle,
    USAGE_PREFIX_ANCHOR_BYTES,
    offset - USAGE_PREFIX_ANCHOR_BYTES,
  );
  if (tail === null) return { matched: false, bytesRead: head.length };
  return {
    matched: tail.equals(tailAnchor),
    bytesRead: head.length + tail.length,
  };
}
