/**
 * Exact two-level radix histogram for non-negative finite latency/TTFT samples.
 *
 * Integer values in [0, 65535] ms are counted at exact 1ms resolution using a
 * 256-slot coarse array and lazily allocated 256-slot fine arrays. Larger
 * integers and rare non-integer floats are kept verbatim so p95 calculations
 * remain bit-for-bit identical to `computeLatencyStats(samples).p95` while
 * running in microseconds on 100k+ row logs.
 */

const FINE_SHIFT = 8;
const FINE_SIZE = 1 << FINE_SHIFT; // 256
const FINE_MASK = FINE_SIZE - 1;
const COARSE_SIZE = 256;
const RADIX_LIMIT = COARSE_SIZE * FINE_SIZE; // 65,536 ms

export class LatencyHistogram {
  private readonly coarse = new Uint32Array(COARSE_SIZE);
  private readonly fine: (Uint32Array | undefined)[] = new Array(COARSE_SIZE);
  private readonly overflowHigh: number[] = [];
  private readonly nonIntegers: number[] = [];
  private intCount = 0;
  private totalCount = 0;

  get count(): number {
    return this.totalCount;
  }

  get integerCount(): number {
    return this.intCount;
  }

  add(value: number): void {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      return;
    }
    this.totalCount += 1;
    if (Number.isInteger(value) && value < RADIX_LIMIT) {
      const bucket = value >>> FINE_SHIFT;
      let fineBucket = this.fine[bucket];
      if (!fineBucket) {
        fineBucket = new Uint32Array(FINE_SIZE);
        this.fine[bucket] = fineBucket;
      }
      this.coarse[bucket]! += 1;
      fineBucket[value & FINE_MASK]! += 1;
      this.intCount += 1;
      return;
    }
    if (Number.isInteger(value)) {
      this.overflowHigh.push(value);
      return;
    }
    this.nonIntegers.push(value);
  }

  coarseAt(bucket: number): number {
    return this.coarse[bucket]!;
  }

  fineAt(bucket: number, slot: number): number {
    const fineBucket = this.fine[bucket];
    return fineBucket ? fineBucket[slot]! : 0;
  }

  appendOverflowHigh(target: number[]): void {
    for (let i = 0; i < this.overflowHigh.length; i++) {
      target.push(this.overflowHigh[i]!);
    }
  }

  appendNonIntegers(target: number[]): void {
    for (let i = 0; i < this.nonIntegers.length; i++) {
      target.push(this.nonIntegers[i]!);
    }
  }

  get hasNonIntegers(): boolean {
    return this.nonIntegers.length > 0;
  }
}

function findIntegerAtRank(
  histograms: readonly LatencyHistogram[],
  rank: number,
): number {
  let seen = 0;
  for (let b = 0; b < COARSE_SIZE; b++) {
    let bucketSum = 0;
    for (let h = 0; h < histograms.length; h++) {
      bucketSum += histograms[h]!.coarseAt(b);
    }
    if (seen + bucketSum > rank) {
      const base = b << FINE_SHIFT;
      for (let s = 0; s < FINE_SIZE; s++) {
        let slotSum = 0;
        for (let h = 0; h < histograms.length; h++) {
          slotSum += histograms[h]!.fineAt(b, s);
        }
        seen += slotSum;
        if (seen > rank) return base + s;
      }
    }
    seen += bucketSum;
  }
  return RADIX_LIMIT - 1;
}

function valueAtRankIntegerOnly(
  histograms: readonly LatencyHistogram[],
  intTotal: number,
  sortedHigh: readonly number[],
  rank: number,
): number {
  if (rank < intTotal) {
    return findIntegerAtRank(histograms, rank);
  }
  return sortedHigh[rank - intTotal]!;
}

function valueAtRankMixed(
  histograms: readonly LatencyHistogram[],
  sortedHigh: readonly number[],
  sortedFloats: readonly number[],
  rank: number,
): number {
  let seen = 0;
  let fIdx = 0;
  const fLen = sortedFloats.length;

  for (let b = 0; b < COARSE_SIZE; b++) {
    const base = b << FINE_SHIFT;
    const end = base + FINE_SIZE;

    while (fIdx < fLen && sortedFloats[fIdx]! < base) {
      if (seen === rank) return sortedFloats[fIdx]!;
      seen += 1;
      fIdx += 1;
    }

    let bucketSum = 0;
    for (let h = 0; h < histograms.length; h++) {
      bucketSum += histograms[h]!.coarseAt(b);
    }
    const floatsInBucket = fIdx < fLen && sortedFloats[fIdx]! < end;
    if (!floatsInBucket && seen + bucketSum <= rank) {
      seen += bucketSum;
      continue;
    }

    for (let s = 0; s < FINE_SIZE; s++) {
      const val = base + s;
      while (fIdx < fLen && sortedFloats[fIdx]! < val) {
        if (seen === rank) return sortedFloats[fIdx]!;
        seen += 1;
        fIdx += 1;
      }
      let slotSum = 0;
      for (let h = 0; h < histograms.length; h++) {
        slotSum += histograms[h]!.fineAt(b, s);
      }
      if (seen + slotSum > rank) return val;
      seen += slotSum;
    }
  }

  let hIdx = 0;
  const hLen = sortedHigh.length;
  while (hIdx < hLen || fIdx < fLen) {
    const takeFloat =
      fIdx < fLen && (hIdx >= hLen || sortedFloats[fIdx]! <= sortedHigh[hIdx]!);
    const val = takeFloat ? sortedFloats[fIdx++]! : sortedHigh[hIdx++]!;
    if (seen === rank) return val;
    seen += 1;
  }
  return 0;
}

/**
 * Compute exact p95 across one or more `LatencyHistogram`s, matching
 * `computeLatencyStats(samples).p95` (R type 7 linear interpolation + Math.round).
 */
export function computeExactP95(
  histograms: readonly LatencyHistogram[],
): number {
  let total = 0;
  let intTotal = 0;
  let anyFloats = false;
  for (let i = 0; i < histograms.length; i++) {
    const h = histograms[i]!;
    total += h.count;
    intTotal += h.integerCount;
    if (h.hasNonIntegers) anyFloats = true;
  }
  if (total === 0) return 0;

  const rank = 0.95 * (total - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);

  const high: number[] = [];
  if (hi >= intTotal || anyFloats) {
    for (let i = 0; i < histograms.length; i++) {
      histograms[i]!.appendOverflowHigh(high);
    }
    if (high.length > 1) high.sort((a, b) => a - b);
  }

  let loVal: number;
  let hiVal: number;
  if (!anyFloats) {
    loVal = valueAtRankIntegerOnly(histograms, intTotal, high, lo);
    hiVal =
      lo === hi
        ? loVal
        : valueAtRankIntegerOnly(histograms, intTotal, high, hi);
  } else {
    const floats: number[] = [];
    for (let i = 0; i < histograms.length; i++) {
      histograms[i]!.appendNonIntegers(floats);
    }
    if (floats.length > 1) floats.sort((a, b) => a - b);
    loVal = valueAtRankMixed(histograms, high, floats, lo);
    hiVal = lo === hi ? loVal : valueAtRankMixed(histograms, high, floats, hi);
  }

  if (lo === hi) return Math.round(loVal);
  return Math.round(loVal + (hiVal - loVal) * (rank - lo));
}
