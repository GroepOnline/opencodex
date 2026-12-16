import { baseProviderLabel } from "../providers/label";
import {
  effectiveServiceTier,
  estimateComboCost,
  estimateRequestCost,
} from "./cost";
import {
  flushUsageLog,
  incrementUsageFullReads,
  listUsageLogFilesAsync,
  readUsageFileAsync,
  registerUsagePartitionCacheReset,
  selectUsageFilesForRange,
  usageFileRevisionKey,
  usageLogRevisionKey,
  type PersistedUsageEntry,
  type UsageFileRevision,
  type UsageLogFileInfo,
  type UsageStatus,
} from "./log";
import { stat as statAsync } from "node:fs/promises";
import { computeLatencyStats } from "./percentiles";
import { usageDisplayTotalTokens } from "./totals";
import {
  addEstimatedCost,
  addTokens,
  antigravityUsageModel,
  blankTotals,
  bumpStatus,
  finalizeCoverage,
  foldAttributionStatuses,
  isMeasuredStatus,
  localDateKey,
  rangeWindow,
  USAGE_DAY_MS,
  usageAttributions,
  usageEntryMatchesSurface,
  usageModelKey,
  type UsageDay,
  type UsageDayModel,
  type UsageModel,
  type UsageProvider,
  type UsageRange,
  type UsageSummary,
  type UsageSummaryTotals,
  type UsageSurface,
} from "./summary";

const ALL_SURFACES: readonly UsageSurface[] = [
  "all",
  "codex",
  "claude",
  "grok",
];

const MAX_BOUNDARY_ENTRY_CACHE_SIZE = 4;

export interface SurfacePartitionRollup {
  totals: UsageSummaryTotals;
  status429: number;
  status502: number;
  durations: number[];
  ttfts: number[];
  minTimestamp: number | null;
  maxTimestamp: number | null;
  days: Map<string, UsageDay>;
  models: Map<string, UsageModel>;
  providers: Map<string, UsageProvider>;
}

export interface UsagePartitionRollup {
  revision: UsageFileRevision;
  revisionKey: string;
  minTimestamp: number | null;
  maxTimestamp: number | null;
  bySurface: Record<UsageSurface, SurfacePartitionRollup>;
}

interface BoundaryEntriesCacheRecord {
  revisionKey: string;
  entries: PersistedUsageEntry[];
}

const partitionRollupCache = new Map<string, UsagePartitionRollup>();
const boundaryEntriesCache = new Map<string, BoundaryEntriesCacheRecord>();
const partitionCacheStats = {
  partitionReads: 0,
  partitionCacheHits: 0,
};

export function usagePartitionCacheStatsForTests(): Readonly<
  typeof partitionCacheStats
> {
  return { ...partitionCacheStats };
}

export function resetUsagePartitionRollupCacheForTests(): void {
  partitionRollupCache.clear();
  boundaryEntriesCache.clear();
  partitionCacheStats.partitionReads = 0;
  partitionCacheStats.partitionCacheHits = 0;
}

registerUsagePartitionCacheReset(resetUsagePartitionRollupCacheForTests);

function emptySurfaceRollup(): SurfacePartitionRollup {
  return {
    totals: blankTotals(),
    status429: 0,
    status502: 0,
    durations: [],
    ttfts: [],
    minTimestamp: null,
    maxTimestamp: null,
    days: new Map(),
    models: new Map(),
    providers: new Map(),
  };
}

function accumulateDayAndAttributions(
  entry: PersistedUsageEntry,
  rollup: SurfacePartitionRollup,
  dayModelMaps: Map<string, Map<string, UsageDayModel>>,
  dayModelReqs: Map<string, Set<string>>,
): void {
  const key = localDateKey(entry.timestamp);
  let day = rollup.days.get(key);
  if (!day) {
    day = {
      date: key,
      requests: 0,
      measuredRequests: 0,
      reportedRequests: 0,
      totalTokens: 0,
      models: [],
    };
    rollup.days.set(key, day);
  }
  day.requests += 1;
  if (isMeasuredStatus(entry.usageStatus)) day.measuredRequests += 1;
  if (entry.usageStatus === "reported") day.reportedRequests += 1;
  day.totalTokens +=
    usageDisplayTotalTokens(entry.usage, entry.totalTokens) ?? 0;

  let dayModels = dayModelMaps.get(key);
  if (!dayModels) {
    dayModels = new Map();
    dayModelMaps.set(key, dayModels);
  }
  for (const attr of usageAttributions(entry)) {
    const providerKey = baseProviderLabel(attr.provider);
    const mKey = usageModelKey(providerKey, attr.model);
    let m = dayModels.get(mKey);
    if (!m) {
      m = {
        model: attr.model,
        provider: providerKey,
        requests: 0,
        attemptCount: 0,
        totalTokens: 0,
      };
      dayModels.set(mKey, m);
    }
    const reqKey = `${key}\0${mKey}`;
    let reqs = dayModelReqs.get(reqKey);
    if (!reqs) {
      reqs = new Set();
      dayModelReqs.set(reqKey, reqs);
    }
    reqs.add(attr.requestId);
    m.requests = reqs.size;
    m.attemptCount += 1;
    m.totalTokens += usageDisplayTotalTokens(attr.usage, attr.totalTokens) ?? 0;
  }
}

function accumulateModelAndProvider(
  entry: PersistedUsageEntry,
  rollup: SurfacePartitionRollup,
  modelStatuses: Map<string, Map<string, UsageStatus[]>>,
  providerStatuses: Map<string, Map<string, UsageStatus[]>>,
): void {
  for (const attr of usageAttributions(entry)) {
    const providerKey = baseProviderLabel(attr.provider);
    const mKey = usageModelKey(providerKey, attr.model);
    let model = rollup.models.get(mKey);
    if (!model) {
      model = {
        provider: providerKey,
        model: attr.model,
        ...(attr.resolvedModel ? { resolvedModel: attr.resolvedModel } : {}),
        requests: 0,
        attemptCount: 0,
        measuredRequests: 0,
        reportedRequests: 0,
        estimatedRequests: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        shareRatio: 0,
      };
      rollup.models.set(mKey, model);
    }
    model.attemptCount += 1;
    let mReqs = modelStatuses.get(mKey);
    if (!mReqs) {
      mReqs = new Map();
      modelStatuses.set(mKey, mReqs);
    }
    const mList = mReqs.get(attr.requestId) ?? [];
    mList.push(attr.usageStatus);
    mReqs.set(attr.requestId, mList);

    let provider = rollup.providers.get(providerKey);
    if (!provider) {
      provider = {
        provider: providerKey,
        requests: 0,
        attemptCount: 0,
        measuredRequests: 0,
        reportedRequests: 0,
        estimatedRequests: 0,
        totalTokens: 0,
        shareRatio: 0,
      };
      rollup.providers.set(providerKey, provider);
    }
    provider.attemptCount += 1;
    let pReqs = providerStatuses.get(providerKey);
    if (!pReqs) {
      pReqs = new Map();
      providerStatuses.set(providerKey, pReqs);
    }
    const pList = pReqs.get(attr.requestId) ?? [];
    pList.push(attr.usageStatus);
    pReqs.set(attr.requestId, pList);

    if (attr.usage) {
      const tokens = usageDisplayTotalTokens(attr.usage, attr.totalTokens) ?? 0;
      model.inputTokens += attr.usage.inputTokens;
      model.outputTokens += attr.usage.outputTokens;
      model.totalTokens += tokens;
      provider.totalTokens += tokens;
    }
  }
}

function accumulateEntryCostForRollup(
  entry: PersistedUsageEntry,
  rollup: SurfacePartitionRollup,
): void {
  const tier = effectiveServiceTier(entry);
  const estimate = entry.attempts?.length
    ? estimateComboCost(entry.attempts, undefined, tier)
    : estimateRequestCost({
        provider: entry.provider,
        model: entry.model,
        usage: entry.usage,
        usageStatus: entry.usageStatus,
        serviceTier: tier,
      });
  if (!estimate) return;
  if (entry.attempts?.length && estimate.attempts) {
    for (const attemptEst of estimate.attempts) {
      const aProviderKey = baseProviderLabel(attemptEst.provider);
      const aKey = usageModelKey(
        aProviderKey,
        antigravityUsageModel(attemptEst.provider, attemptEst.model),
      );
      const m = rollup.models.get(aKey);
      if (m)
        m.estimatedCostUsd = (m.estimatedCostUsd ?? 0) + attemptEst.cost.total;
      const p = rollup.providers.get(aProviderKey);
      if (p)
        p.estimatedCostUsd = (p.estimatedCostUsd ?? 0) + attemptEst.cost.total;
    }
    return;
  }
  const providerKey = baseProviderLabel(entry.provider);
  const key = usageModelKey(
    providerKey,
    antigravityUsageModel(entry.provider, entry.model),
  );
  const m = rollup.models.get(key);
  if (m) m.estimatedCostUsd = (m.estimatedCostUsd ?? 0) + estimate.cost.total;
  const p = rollup.providers.get(providerKey);
  if (p) p.estimatedCostUsd = (p.estimatedCostUsd ?? 0) + estimate.cost.total;
}

function finalizeRollupRequestCounts(
  rollup: SurfacePartitionRollup,
  dayModelMaps: Map<string, Map<string, UsageDayModel>>,
  modelStatuses: Map<string, Map<string, UsageStatus[]>>,
  providerStatuses: Map<string, Map<string, UsageStatus[]>>,
): void {
  for (const [dateKey, day] of rollup.days) {
    const models = dayModelMaps.get(dateKey);
    if (models) day.models = [...models.values()];
  }
  for (const [key, model] of rollup.models) {
    const groups = modelStatuses.get(key) ?? new Map();
    model.requests = groups.size;
    for (const statuses of groups.values()) {
      const status = foldAttributionStatuses(statuses);
      if (isMeasuredStatus(status)) model.measuredRequests += 1;
      if (status === "reported") model.reportedRequests += 1;
      else if (status === "estimated") model.estimatedRequests += 1;
    }
  }
  for (const [key, provider] of rollup.providers) {
    const groups = providerStatuses.get(key) ?? new Map();
    provider.requests = groups.size;
    for (const statuses of groups.values()) {
      const status = foldAttributionStatuses(statuses);
      if (isMeasuredStatus(status)) provider.measuredRequests += 1;
      if (status === "reported") provider.reportedRequests += 1;
      else if (status === "estimated") provider.estimatedRequests += 1;
    }
  }
}

export function buildSurfaceRollup(
  entries: PersistedUsageEntry[],
  surface: UsageSurface,
): SurfacePartitionRollup {
  const rollup = emptySurfaceRollup();
  const dayModelMaps = new Map<string, Map<string, UsageDayModel>>();
  const dayModelReqs = new Map<string, Set<string>>();
  const modelStatuses = new Map<string, Map<string, UsageStatus[]>>();
  const providerStatuses = new Map<string, Map<string, UsageStatus[]>>();

  for (const entry of entries) {
    if (!usageEntryMatchesSurface(entry, surface)) continue;
    if (rollup.minTimestamp === null || entry.timestamp < rollup.minTimestamp) {
      rollup.minTimestamp = entry.timestamp;
    }
    if (rollup.maxTimestamp === null || entry.timestamp > rollup.maxTimestamp) {
      rollup.maxTimestamp = entry.timestamp;
    }
    bumpStatus(rollup.totals, entry.usageStatus);
    rollup.totals.attemptCount += entry.attempts?.length ?? 1;
    addTokens(rollup.totals, entry);
    addEstimatedCost(rollup.totals, entry);
    if (
      typeof entry.durationMs === "number" &&
      Number.isFinite(entry.durationMs) &&
      entry.durationMs >= 0
    ) {
      rollup.durations.push(entry.durationMs);
    }
    if (
      typeof entry.firstOutputMs === "number" &&
      Number.isFinite(entry.firstOutputMs) &&
      entry.firstOutputMs >= 0
    ) {
      rollup.ttfts.push(entry.firstOutputMs);
    }
    if (entry.status === 429) rollup.status429 += 1;
    else if (entry.status === 502) rollup.status502 += 1;

    accumulateDayAndAttributions(entry, rollup, dayModelMaps, dayModelReqs);
    accumulateModelAndProvider(entry, rollup, modelStatuses, providerStatuses);
    accumulateEntryCostForRollup(entry, rollup);
  }

  finalizeRollupRequestCounts(
    rollup,
    dayModelMaps,
    modelStatuses,
    providerStatuses,
  );
  return rollup;
}

export function buildPartitionRollup(
  entries: PersistedUsageEntry[],
  revision: UsageFileRevision,
): UsagePartitionRollup {
  const bySurface = {} as Record<UsageSurface, SurfacePartitionRollup>;
  for (const surface of ALL_SURFACES) {
    bySurface[surface] = buildSurfaceRollup(entries, surface);
  }
  return {
    revision,
    revisionKey: usageFileRevisionKey(revision),
    minTimestamp: bySurface.all.minTimestamp,
    maxTimestamp: bySurface.all.maxTimestamp,
    bySurface,
  };
}

function mergeTotalsFromRollup(
  target: UsageSummaryTotals,
  source: UsageSummaryTotals,
): void {
  target.requests += source.requests;
  target.attemptCount += source.attemptCount;
  target.measuredRequests += source.measuredRequests;
  target.reportedRequests += source.reportedRequests;
  target.unreportedRequests += source.unreportedRequests;
  target.unsupportedRequests += source.unsupportedRequests;
  target.estimatedRequests += source.estimatedRequests;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.cacheReadInputTokens += source.cacheReadInputTokens;
  target.cacheCreationInputTokens += source.cacheCreationInputTokens;
  target.reasoningOutputTokens += source.reasoningOutputTokens;
  target.totalTokens += source.totalTokens;
  target.estimatedCostUsd += source.estimatedCostUsd;
  target.pricedRequests += source.pricedRequests;
  target.unpricedRequests += source.unpricedRequests;
  target.unmeteredRequests += source.unmeteredRequests;
}

function mergeDaysFromRollup(
  grid: Map<string, UsageDay>,
  dayModelMaps: Map<string, Map<string, UsageDayModel>>,
  rollup: SurfacePartitionRollup,
): void {
  for (const [dateKey, srcDay] of rollup.days) {
    let day = grid.get(dateKey);
    if (!day) {
      day = {
        date: dateKey,
        requests: 0,
        measuredRequests: 0,
        reportedRequests: 0,
        totalTokens: 0,
        models: [],
      };
      grid.set(dateKey, day);
    }
    day.requests += srcDay.requests;
    day.measuredRequests += srcDay.measuredRequests;
    day.reportedRequests += srcDay.reportedRequests;
    day.totalTokens += srcDay.totalTokens;

    let models = dayModelMaps.get(dateKey);
    if (!models) {
      models = new Map();
      dayModelMaps.set(dateKey, models);
    }
    for (const srcModel of srcDay.models) {
      const mKey = usageModelKey(srcModel.provider, srcModel.model);
      let m = models.get(mKey);
      if (!m) {
        m = {
          model: srcModel.model,
          provider: srcModel.provider,
          requests: 0,
          attemptCount: 0,
          totalTokens: 0,
        };
        models.set(mKey, m);
      }
      m.requests += srcModel.requests;
      m.attemptCount += srcModel.attemptCount;
      m.totalTokens += srcModel.totalTokens;
    }
  }
}

function mergeModelsAndProvidersFromRollup(
  modelsByKey: Map<string, UsageModel>,
  providersByKey: Map<string, UsageProvider>,
  rollup: SurfacePartitionRollup,
): void {
  for (const [key, src] of rollup.models) {
    let dst = modelsByKey.get(key);
    if (!dst) {
      dst = {
        provider: src.provider,
        model: src.model,
        ...(src.resolvedModel ? { resolvedModel: src.resolvedModel } : {}),
        requests: 0,
        attemptCount: 0,
        measuredRequests: 0,
        reportedRequests: 0,
        estimatedRequests: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        shareRatio: 0,
      };
      modelsByKey.set(key, dst);
    }
    dst.requests += src.requests;
    dst.attemptCount += src.attemptCount;
    dst.measuredRequests += src.measuredRequests;
    dst.reportedRequests += src.reportedRequests;
    dst.estimatedRequests += src.estimatedRequests;
    dst.totalTokens += src.totalTokens;
    dst.inputTokens += src.inputTokens;
    dst.outputTokens += src.outputTokens;
    if (typeof src.estimatedCostUsd === "number") {
      dst.estimatedCostUsd = (dst.estimatedCostUsd ?? 0) + src.estimatedCostUsd;
    }
  }

  for (const [key, src] of rollup.providers) {
    let dst = providersByKey.get(key);
    if (!dst) {
      dst = {
        provider: src.provider,
        requests: 0,
        attemptCount: 0,
        measuredRequests: 0,
        reportedRequests: 0,
        estimatedRequests: 0,
        totalTokens: 0,
        shareRatio: 0,
      };
      providersByKey.set(key, dst);
    }
    dst.requests += src.requests;
    dst.attemptCount += src.attemptCount;
    dst.measuredRequests += src.measuredRequests;
    dst.reportedRequests += src.reportedRequests;
    dst.estimatedRequests += src.estimatedRequests;
    dst.totalTokens += src.totalTokens;
    if (typeof src.estimatedCostUsd === "number") {
      dst.estimatedCostUsd = (dst.estimatedCostUsd ?? 0) + src.estimatedCostUsd;
    }
  }
}

export function mergeSurfaceRollups(options: {
  rollups: SurfacePartitionRollup[];
  range: UsageRange;
  surface: UsageSurface;
  now: number;
}): UsageSummary {
  const { rollups, range, surface, now } = options;
  const window = rangeWindow(range, now);
  const totals = blankTotals();
  const durations: number[] = [];
  const ttfts: number[] = [];
  let status429 = 0;
  let status502 = 0;
  let oldestTs: number | null = null;

  for (const rollup of rollups) {
    mergeTotalsFromRollup(totals, rollup.totals);
    status429 += rollup.status429;
    status502 += rollup.status502;
    for (const d of rollup.durations) durations.push(d);
    for (const t of rollup.ttfts) ttfts.push(t);
    if (
      rollup.minTimestamp !== null &&
      (oldestTs === null || rollup.minTimestamp < oldestTs)
    ) {
      oldestTs = rollup.minTimestamp;
    }
  }

  finalizeCoverage(totals);
  totals.latencySampleCount = durations.length;
  totals.ttftSampleCount = ttfts.length;
  totals.p95LatencyMs = computeLatencyStats(durations).p95;
  totals.p95TtftMs = computeLatencyStats(ttfts).p95;
  totals.cacheReadRatio =
    totals.inputTokens === 0
      ? 0
      : totals.cacheReadInputTokens / totals.inputTokens;
  totals.ratio429 = totals.requests === 0 ? 0 : status429 / totals.requests;
  totals.ratio502 = totals.requests === 0 ? 0 : status502 / totals.requests;

  const dayCount =
    range === "all"
      ? oldestTs === null
        ? 1
        : Math.max(1, Math.ceil((now - oldestTs) / USAGE_DAY_MS) + 1)
      : window.days;
  const grid = new Map<string, UsageDay>();
  const dayModelMaps = new Map<string, Map<string, UsageDayModel>>();
  for (let i = dayCount - 1; i >= 0; i -= 1) {
    const key = localDateKey(now - i * USAGE_DAY_MS);
    grid.set(key, {
      date: key,
      requests: 0,
      measuredRequests: 0,
      reportedRequests: 0,
      totalTokens: 0,
      models: [],
    });
  }

  const modelsByKey = new Map<string, UsageModel>();
  const providersByKey = new Map<string, UsageProvider>();
  for (const rollup of rollups) {
    mergeDaysFromRollup(grid, dayModelMaps, rollup);
    mergeModelsAndProvidersFromRollup(modelsByKey, providersByKey, rollup);
  }

  const days = [...grid.values()].sort((a, b) => a.date.localeCompare(b.date));
  for (const day of days) {
    const models = dayModelMaps.get(day.date);
    if (models) {
      day.models = [...models.values()].sort((a, b) => b.requests - a.requests);
    }
  }

  const models = [...modelsByKey.values()];
  for (const m of models) {
    m.shareRatio =
      totals.totalTokens === 0 ? 0 : m.totalTokens / totals.totalTokens;
  }
  models.sort((a, b) => b.requests - a.requests);

  const providers = [...providersByKey.values()];
  for (const p of providers) {
    p.shareRatio =
      totals.totalTokens === 0 ? 0 : p.totalTokens / totals.totalTokens;
  }
  providers.sort((a, b) => b.requests - a.requests);

  return {
    range,
    surface,
    since: window.since,
    generatedAt: now,
    summary: totals,
    days,
    models,
    providers,
  };
}

function storeBoundaryEntries(
  path: string,
  revisionKey: string,
  entries: PersistedUsageEntry[],
): void {
  if (boundaryEntriesCache.has(path)) boundaryEntriesCache.delete(path);
  boundaryEntriesCache.set(path, { revisionKey, entries });
  while (boundaryEntriesCache.size > MAX_BOUNDARY_ENTRY_CACHE_SIZE) {
    const oldestKey = boundaryEntriesCache.keys().next().value;
    if (oldestKey !== undefined) boundaryEntriesCache.delete(oldestKey);
    else break;
  }
}

function nextLocalMidnight(now: number): number {
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  return next.getTime();
}

async function statUsageFileRevision(
  file: UsageLogFileInfo,
): Promise<UsageFileRevision> {
  const stat = await statAsync(file.path);
  if (!stat.isFile()) throw new Error("usage log is not a regular file");
  return {
    path: file.path,
    dateKey: file.dateKey,
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    birthtimeMs: Number(stat.birthtimeMs),
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeMs),
    ctimeMs: Number(stat.ctimeMs),
  };
}

async function loadOrReusePartition(
  file: UsageLogFileInfo,
  observedRev: UsageFileRevision,
  since: number | null,
  isBoundaryCandidate: boolean,
): Promise<{
  rollup: UsagePartitionRollup;
  boundaryEntries: PersistedUsageEntry[] | null;
  didReadFromDisk: boolean;
}> {
  const observedKey = usageFileRevisionKey(observedRev);
  const cached = partitionRollupCache.get(file.path);
  if (cached && cached.revisionKey === observedKey) {
    const needsBoundarySlice =
      since !== null &&
      cached.minTimestamp !== null &&
      cached.minTimestamp < since &&
      cached.maxTimestamp !== null &&
      cached.maxTimestamp >= since;
    if (!needsBoundarySlice) {
      partitionCacheStats.partitionCacheHits += 1;
      return { rollup: cached, boundaryEntries: null, didReadFromDisk: false };
    }
    const cachedBoundary = boundaryEntriesCache.get(file.path);
    if (cachedBoundary && cachedBoundary.revisionKey === observedKey) {
      partitionCacheStats.partitionCacheHits += 1;
      return {
        rollup: cached,
        boundaryEntries: cachedBoundary.entries,
        didReadFromDisk: false,
      };
    }
  }

  const loaded = await readUsageFileAsync(file);
  partitionCacheStats.partitionReads += 1;
  const rollup = buildPartitionRollup(loaded.entries, loaded.revision);
  partitionRollupCache.set(file.path, rollup);
  const needsBoundary =
    since !== null &&
    rollup.minTimestamp !== null &&
    rollup.minTimestamp < since &&
    rollup.maxTimestamp !== null &&
    rollup.maxTimestamp >= since;
  if (needsBoundary || (since !== null && isBoundaryCandidate)) {
    storeBoundaryEntries(file.path, rollup.revisionKey, loaded.entries);
  } else {
    boundaryEntriesCache.delete(file.path);
  }
  return {
    rollup,
    boundaryEntries: needsBoundary ? loaded.entries : null,
    didReadFromDisk: true,
  };
}

export async function summarizeUsageForManagement(options: {
  range: UsageRange;
  surface: UsageSurface;
  now: number;
}): Promise<{
  summary: UsageSummary;
  revisionKey: string;
  expiresAt: number;
}> {
  const { range, surface, now } = options;
  flushUsageLog();
  const files = selectUsageFilesForRange(
    await listUsageLogFilesAsync(),
    range,
    now,
  );
  const window = rangeWindow(range, now);
  const windowMs =
    range === "7d"
      ? 7 * USAGE_DAY_MS
      : range === "30d"
        ? 30 * USAGE_DAY_MS
        : null;
  let expiresAt = nextLocalMidnight(now);

  if (files.length === 0) {
    return {
      summary: mergeSurfaceRollups({ rollups: [], range, surface, now }),
      revisionKey: "missing",
      expiresAt,
    };
  }

  const observedRevs = await Promise.all(files.map(statUsageFileRevision));
  const surfaceRollups: SurfacePartitionRollup[] = [];
  const finalRevs: UsageFileRevision[] = [];
  let anyDiskRead = false;

  const firstPartitionIndex = files.findIndex((file) => !file.isLegacy);
  for (let i = 0; i < files.length; i += 1) {
    const loaded = await loadOrReusePartition(
      files[i]!,
      observedRevs[i]!,
      window.since,
      files[i]!.isLegacy || i === firstPartitionIndex,
    );
    if (loaded.didReadFromDisk) anyDiskRead = true;
    finalRevs.push(loaded.rollup.revision);

    if (
      window.since !== null &&
      loaded.rollup.maxTimestamp !== null &&
      loaded.rollup.maxTimestamp < window.since
    ) {
      continue;
    }

    if (loaded.boundaryEntries !== null && window.since !== null) {
      const filtered = loaded.boundaryEntries.filter(
        (entry) => entry.timestamp >= window.since!,
      );
      if (windowMs !== null) {
        for (const entry of filtered) {
          if (!usageEntryMatchesSurface(entry, surface)) continue;
          const expiry = entry.timestamp + windowMs;
          if (expiry > now && expiry < expiresAt) expiresAt = expiry;
        }
      }
      surfaceRollups.push(buildSurfaceRollup(filtered, surface));
    } else {
      const partRollup = loaded.rollup.bySurface[surface];
      if (windowMs !== null && partRollup.minTimestamp !== null) {
        const expiry = partRollup.minTimestamp + windowMs;
        if (expiry > now && expiry < expiresAt) expiresAt = expiry;
      }
      surfaceRollups.push(partRollup);
    }
  }

  if (anyDiskRead) incrementUsageFullReads();

  return {
    summary: mergeSurfaceRollups({
      rollups: surfaceRollups,
      range,
      surface,
      now,
    }),
    revisionKey: usageLogRevisionKey({ files: finalRevs }),
    expiresAt,
  };
}
