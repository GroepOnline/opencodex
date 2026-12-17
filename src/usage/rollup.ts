import { baseProviderLabel } from "../providers/label";
import {
  effectiveServiceTier,
  estimateComboCost,
  estimateRequestCost,
} from "./cost";
import { computeExactP95, LatencyHistogram } from "./latency-histogram";
import type { PersistedUsageEntry, UsageStatus } from "./log";
import {
  addTokens,
  antigravityUsageModel,
  blankTotals,
  bumpStatus,
  finalizeCoverage,
  foldAttributionStatuses,
  isMeasuredStatus,
  localDateKey,
  localDateKeyDaysAgo,
  rangeWindow,
  summarizeUsage,
  usageAttributions,
  usageModelIdentity,
  usageModelKey,
  type UsageAttribution,
  type UsageDay,
  type UsageDayModel,
  type UsageModel,
  type UsageProvider,
  type UsageRange,
  type UsageSummary,
  type UsageSummaryTotals,
  type UsageSurface,
} from "./summary";
import { usageDisplayTotalTokens } from "./totals";

const DAY_MS = 86_400_000;

type SurfaceBucket = "codex" | "claude" | "grok" | "other";
const ALL_SURFACE_BUCKETS: readonly SurfaceBucket[] = [
  "codex",
  "claude",
  "grok",
  "other",
];

interface ModelAccum {
  firstSeenOrder: number;
  provider: string;
  model: string;
  resolvedModel?: string;
  requests: number;
  attemptCount: number;
  measuredRequests: number;
  reportedRequests: number;
  estimatedRequests: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd?: number;
}

interface ProviderAccum {
  firstSeenOrder: number;
  provider: string;
  requests: number;
  attemptCount: number;
  measuredRequests: number;
  reportedRequests: number;
  estimatedRequests: number;
  totalTokens: number;
  estimatedCostUsd?: number;
}

interface DayModelAccum extends UsageDayModel {
  firstSeenOrder: number;
}

interface DayBucket {
  date: string;
  minTimestamp: number;
  maxTimestamp: number;
  totals: UsageSummaryTotals;
  status429: number;
  status502: number;
  dayRequests: number;
  dayMeasuredRequests: number;
  dayReportedRequests: number;
  dayTotalTokens: number;
  dayModels: Map<string, DayModelAccum>;
  models: Map<string, ModelAccum>;
  providers: Map<string, ProviderAccum>;
  durations: LatencyHistogram;
  ttfts: LatencyHistogram;
  entries: PersistedUsageEntry[];
}

function surfaceBucketFor(entry: PersistedUsageEntry): SurfaceBucket {
  if (entry.surface === "claude" || entry.surface === "claude-desktop") {
    return "claude";
  }
  if (entry.surface === "grok") return "grok";
  if (entry.surface === undefined || entry.surface === "codex") return "codex";
  return "other";
}

function surfaceBucketsFor(surface: UsageSurface): readonly SurfaceBucket[] {
  if (surface === "all") return ALL_SURFACE_BUCKETS;
  return [surface];
}

function createDayBucket(date: string): DayBucket {
  return {
    date,
    minTimestamp: Number.POSITIVE_INFINITY,
    maxTimestamp: Number.NEGATIVE_INFINITY,
    totals: blankTotals(),
    status429: 0,
    status502: 0,
    dayRequests: 0,
    dayMeasuredRequests: 0,
    dayReportedRequests: 0,
    dayTotalTokens: 0,
    dayModels: new Map(),
    models: new Map(),
    providers: new Map(),
    durations: new LatencyHistogram(),
    ttfts: new LatencyHistogram(),
    entries: [],
  };
}

function foldModelAttributions(
  bucket: DayBucket,
  attributions: readonly UsageAttribution[],
  order: number,
): void {
  const modelStatuses = new Map<string, UsageStatus[]>();
  const dayModelSeen = new Set<string>();

  for (const attr of attributions) {
    const providerKey = baseProviderLabel(attr.provider);
    const mKey = usageModelKey(providerKey, attr.model);

    let dayModel = bucket.dayModels.get(mKey);
    if (!dayModel) {
      dayModel = {
        firstSeenOrder: order,
        model: attr.model,
        provider: providerKey,
        requests: 0,
        attemptCount: 0,
        totalTokens: 0,
      };
      bucket.dayModels.set(mKey, dayModel);
    }
    if (!dayModelSeen.has(mKey)) {
      dayModelSeen.add(mKey);
      dayModel.requests += 1;
    }
    dayModel.attemptCount += 1;
    dayModel.totalTokens +=
      usageDisplayTotalTokens(attr.usage, attr.totalTokens) ?? 0;

    let model = bucket.models.get(mKey);
    if (!model) {
      model = {
        firstSeenOrder: order,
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
      };
      bucket.models.set(mKey, model);
    }
    model.attemptCount += 1;
    if (attr.usage) {
      model.inputTokens += attr.usage.inputTokens;
      model.outputTokens += attr.usage.outputTokens;
      model.totalTokens +=
        usageDisplayTotalTokens(attr.usage, attr.totalTokens) ?? 0;
    }

    const statuses = modelStatuses.get(mKey);
    if (statuses) statuses.push(attr.usageStatus);
    else modelStatuses.set(mKey, [attr.usageStatus]);
  }

  for (const [mKey, statuses] of modelStatuses) {
    const model = bucket.models.get(mKey)!;
    model.requests += 1;
    const folded = foldAttributionStatuses(statuses);
    if (isMeasuredStatus(folded)) model.measuredRequests += 1;
    if (folded === "reported") model.reportedRequests += 1;
    else if (folded === "estimated") model.estimatedRequests += 1;
  }
}

function foldProviderAttributions(
  bucket: DayBucket,
  attributions: readonly UsageAttribution[],
  order: number,
): void {
  const providerStatuses = new Map<string, UsageStatus[]>();

  for (const attr of attributions) {
    const providerKey = baseProviderLabel(attr.provider);
    let provider = bucket.providers.get(providerKey);
    if (!provider) {
      provider = {
        firstSeenOrder: order,
        provider: providerKey,
        requests: 0,
        attemptCount: 0,
        measuredRequests: 0,
        reportedRequests: 0,
        estimatedRequests: 0,
        totalTokens: 0,
      };
      bucket.providers.set(providerKey, provider);
    }
    provider.attemptCount += 1;
    if (attr.usage) {
      provider.totalTokens +=
        usageDisplayTotalTokens(attr.usage, attr.totalTokens) ?? 0;
    }

    const statuses = providerStatuses.get(providerKey);
    if (statuses) statuses.push(attr.usageStatus);
    else providerStatuses.set(providerKey, [attr.usageStatus]);
  }

  for (const [providerKey, statuses] of providerStatuses) {
    const provider = bucket.providers.get(providerKey)!;
    provider.requests += 1;
    const folded = foldAttributionStatuses(statuses);
    if (isMeasuredStatus(folded)) provider.measuredRequests += 1;
    if (folded === "reported") provider.reportedRequests += 1;
    else if (folded === "estimated") provider.estimatedRequests += 1;
  }
}

function foldEntryCost(bucket: DayBucket, entry: PersistedUsageEntry): void {
  const isUnmetered =
    entry.usageStatus === "unreported" ||
    entry.usageStatus === "unsupported" ||
    (!entry.usage && !entry.attempts?.length);

  if (isUnmetered) {
    bucket.totals.unmeteredRequests += 1;
    if (!entry.attempts?.length) return;
  }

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

  if (!isUnmetered) {
    if (!estimate) {
      bucket.totals.unpricedRequests += 1;
      return;
    }
    bucket.totals.pricedRequests += 1;
    bucket.totals.estimatedCostUsd += estimate.cost.total;
  }
  if (!estimate) return;

  if (entry.attempts?.length && estimate.attempts) {
    for (const attemptEst of estimate.attempts) {
      const aProviderKey = baseProviderLabel(attemptEst.provider);
      const aKey = usageModelKey(
        aProviderKey,
        antigravityUsageModel(attemptEst.provider, attemptEst.model),
      );
      const m = bucket.models.get(aKey);
      if (m)
        m.estimatedCostUsd = (m.estimatedCostUsd ?? 0) + attemptEst.cost.total;
      const p = bucket.providers.get(aProviderKey);
      if (p)
        p.estimatedCostUsd = (p.estimatedCostUsd ?? 0) + attemptEst.cost.total;
    }
    return;
  }

  const providerKey = baseProviderLabel(entry.provider);
  const mKey = usageModelKey(
    providerKey,
    usageModelIdentity(entry.provider, entry.model, entry.resolvedModel).model,
  );
  const m = bucket.models.get(mKey);
  if (m) m.estimatedCostUsd = (m.estimatedCostUsd ?? 0) + estimate.cost.total;
  const p = bucket.providers.get(providerKey);
  if (p) p.estimatedCostUsd = (p.estimatedCostUsd ?? 0) + estimate.cost.total;
}

function foldEntryIntoDayBucket(
  bucket: DayBucket,
  entry: PersistedUsageEntry,
  order: number,
  retainEntry: boolean,
): void {
  if (entry.timestamp < bucket.minTimestamp)
    bucket.minTimestamp = entry.timestamp;
  if (entry.timestamp > bucket.maxTimestamp)
    bucket.maxTimestamp = entry.timestamp;
  if (retainEntry) bucket.entries.push(entry);

  bumpStatus(bucket.totals, entry.usageStatus);
  bucket.totals.attemptCount += entry.attempts?.length ?? 1;
  addTokens(bucket.totals, entry);

  if (entry.status === 429) bucket.status429 += 1;
  else if (entry.status === 502) bucket.status502 += 1;

  if (typeof entry.durationMs === "number") {
    bucket.durations.add(entry.durationMs);
  }
  if (typeof entry.firstOutputMs === "number") {
    bucket.ttfts.add(entry.firstOutputMs);
  }

  bucket.dayRequests += 1;
  if (isMeasuredStatus(entry.usageStatus)) bucket.dayMeasuredRequests += 1;
  if (entry.usageStatus === "reported") bucket.dayReportedRequests += 1;
  bucket.dayTotalTokens +=
    usageDisplayTotalTokens(entry.usage, entry.totalTokens) ?? 0;

  const attributions = usageAttributions(entry);
  foldModelAttributions(bucket, attributions, order);
  foldProviderAttributions(bucket, attributions, order);
  foldEntryCost(bucket, entry);
}

function mergeTotals(
  target: UsageSummaryTotals,
  src: UsageSummaryTotals,
): void {
  target.requests += src.requests;
  target.attemptCount += src.attemptCount;
  target.measuredRequests += src.measuredRequests;
  target.reportedRequests += src.reportedRequests;
  target.unreportedRequests += src.unreportedRequests;
  target.unsupportedRequests += src.unsupportedRequests;
  target.estimatedRequests += src.estimatedRequests;
  target.inputTokens += src.inputTokens;
  target.outputTokens += src.outputTokens;
  target.cachedInputTokens += src.cachedInputTokens;
  target.cacheReadInputTokens += src.cacheReadInputTokens;
  target.cacheCreationInputTokens += src.cacheCreationInputTokens;
  target.reasoningOutputTokens += src.reasoningOutputTokens;
  target.totalTokens += src.totalTokens;
  target.estimatedCostUsd += src.estimatedCostUsd;
  target.pricedRequests += src.pricedRequests;
  target.unpricedRequests += src.unpricedRequests;
  target.unmeteredRequests += src.unmeteredRequests;
}

function mergeDayGrid(
  buckets: readonly DayBucket[],
  range: UsageRange,
  now: number,
  oldestTimestamp: number,
): UsageDay[] {
  const window = rangeWindow(range, now);
  const days =
    range === "all"
      ? Number.isFinite(oldestTimestamp)
        ? Math.max(1, Math.ceil((now - oldestTimestamp) / DAY_MS) + 1)
        : 1
      : window.days;

  const grid = new Map<string, UsageDay>();
  const dayModels = new Map<string, Map<string, DayModelAccum>>();

  for (let i = days - 1; i >= 0; i--) {
    const key = localDateKeyDaysAgo(now, i);
    grid.set(key, {
      date: key,
      requests: 0,
      measuredRequests: 0,
      reportedRequests: 0,
      totalTokens: 0,
      models: [],
    });
  }

  for (const bucket of buckets) {
    let day = grid.get(bucket.date);
    if (!day) {
      day = {
        date: bucket.date,
        requests: 0,
        measuredRequests: 0,
        reportedRequests: 0,
        totalTokens: 0,
        models: [],
      };
      grid.set(bucket.date, day);
    }
    day.requests += bucket.dayRequests;
    day.measuredRequests += bucket.dayMeasuredRequests;
    day.reportedRequests += bucket.dayReportedRequests;
    day.totalTokens += bucket.dayTotalTokens;

    let mergedModels = dayModels.get(bucket.date);
    if (!mergedModels) {
      mergedModels = new Map();
      dayModels.set(bucket.date, mergedModels);
    }
    for (const [mKey, dm] of bucket.dayModels) {
      const existing = mergedModels.get(mKey);
      if (existing) {
        if (dm.firstSeenOrder < existing.firstSeenOrder) {
          existing.firstSeenOrder = dm.firstSeenOrder;
        }
        existing.requests += dm.requests;
        existing.attemptCount += dm.attemptCount;
        existing.totalTokens += dm.totalTokens;
      } else {
        mergedModels.set(mKey, { ...dm });
      }
    }
  }

  const out = [...grid.values()].sort((a, b) => a.date.localeCompare(b.date));
  for (const day of out) {
    const models = dayModels.get(day.date);
    if (models) {
      day.models = [...models.values()]
        .sort(
          (a, b) =>
            b.requests - a.requests || a.firstSeenOrder - b.firstSeenOrder,
        )
        .map(({ firstSeenOrder: _order, ...dm }) => dm);
    }
  }
  return out;
}

function mergeModels(
  buckets: readonly DayBucket[],
  totalTokens: number,
): UsageModel[] {
  const byKey = new Map<string, ModelAccum>();

  for (const bucket of buckets) {
    for (const [key, src] of bucket.models) {
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...src });
        continue;
      }
      if (src.firstSeenOrder < existing.firstSeenOrder) {
        existing.firstSeenOrder = src.firstSeenOrder;
        if (src.resolvedModel !== undefined) {
          existing.resolvedModel = src.resolvedModel;
        } else {
          delete existing.resolvedModel;
        }
      }
      existing.requests += src.requests;
      existing.attemptCount += src.attemptCount;
      existing.measuredRequests += src.measuredRequests;
      existing.reportedRequests += src.reportedRequests;
      existing.estimatedRequests += src.estimatedRequests;
      existing.totalTokens += src.totalTokens;
      existing.inputTokens += src.inputTokens;
      existing.outputTokens += src.outputTokens;
      if (src.estimatedCostUsd !== undefined) {
        existing.estimatedCostUsd =
          (existing.estimatedCostUsd ?? 0) + src.estimatedCostUsd;
      }
    }
  }

  const sorted = [...byKey.values()].sort(
    (a, b) => b.requests - a.requests || a.firstSeenOrder - b.firstSeenOrder,
  );
  const out: UsageModel[] = [];
  for (const m of sorted) {
    out.push({
      provider: m.provider,
      model: m.model,
      ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
      requests: m.requests,
      attemptCount: m.attemptCount,
      measuredRequests: m.measuredRequests,
      reportedRequests: m.reportedRequests,
      estimatedRequests: m.estimatedRequests,
      totalTokens: m.totalTokens,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      shareRatio: totalTokens === 0 ? 0 : m.totalTokens / totalTokens,
      ...(m.estimatedCostUsd !== undefined
        ? { estimatedCostUsd: m.estimatedCostUsd }
        : {}),
    });
  }
  return out;
}

function mergeProviders(
  buckets: readonly DayBucket[],
  totalTokens: number,
): UsageProvider[] {
  const byKey = new Map<string, ProviderAccum>();

  for (const bucket of buckets) {
    for (const [key, src] of bucket.providers) {
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...src });
        continue;
      }
      if (src.firstSeenOrder < existing.firstSeenOrder) {
        existing.firstSeenOrder = src.firstSeenOrder;
      }
      existing.requests += src.requests;
      existing.attemptCount += src.attemptCount;
      existing.measuredRequests += src.measuredRequests;
      existing.reportedRequests += src.reportedRequests;
      existing.estimatedRequests += src.estimatedRequests;
      existing.totalTokens += src.totalTokens;
      if (src.estimatedCostUsd !== undefined) {
        existing.estimatedCostUsd =
          (existing.estimatedCostUsd ?? 0) + src.estimatedCostUsd;
      }
    }
  }

  const sorted = [...byKey.values()].sort(
    (a, b) => b.requests - a.requests || a.firstSeenOrder - b.firstSeenOrder,
  );
  const out: UsageProvider[] = [];
  for (const p of sorted) {
    out.push({
      provider: p.provider,
      requests: p.requests,
      attemptCount: p.attemptCount,
      measuredRequests: p.measuredRequests,
      reportedRequests: p.reportedRequests,
      estimatedRequests: p.estimatedRequests,
      totalTokens: p.totalTokens,
      shareRatio: totalTokens === 0 ? 0 : p.totalTokens / totalTokens,
      ...(p.estimatedCostUsd !== undefined
        ? { estimatedCostUsd: p.estimatedCostUsd }
        : {}),
    });
  }
  return out;
}

export class UsageRollup {
  private readonly surfaces: Record<SurfaceBucket, Map<string, DayBucket>> = {
    codex: new Map(),
    claude: new Map(),
    grok: new Map(),
    other: new Map(),
  };
  private readonly requestOrderById = new Map<string, number>();
  private hasDuplicateRequestIds = false;
  private nextOrder = 0;

  clear(): void {
    for (const key of ALL_SURFACE_BUCKETS) {
      this.surfaces[key].clear();
    }
    this.requestOrderById.clear();
    this.hasDuplicateRequestIds = false;
    this.nextOrder = 0;
  }

  add(entry: PersistedUsageEntry): void {
    this.nextOrder += 1;
    if (this.requestOrderById.has(entry.requestId)) {
      this.hasDuplicateRequestIds = true;
    } else {
      this.requestOrderById.set(entry.requestId, this.nextOrder);
    }

    const surfaceMap = this.surfaces[surfaceBucketFor(entry)];
    const dayKey = localDateKey(entry.timestamp);
    let bucket = surfaceMap.get(dayKey);
    if (!bucket) {
      bucket = createDayBucket(dayKey);
      surfaceMap.set(dayKey, bucket);
    }
    foldEntryIntoDayBucket(bucket, entry, this.nextOrder, true);
  }

  addAll(entries: readonly PersistedUsageEntry[]): void {
    for (let i = 0; i < entries.length; i++) {
      this.add(entries[i]!);
    }
  }

  private collectEntriesForSurface(
    surface: UsageSurface,
  ): PersistedUsageEntry[] {
    const out: PersistedUsageEntry[] = [];
    for (const bucketKey of surfaceBucketsFor(surface)) {
      for (const day of this.surfaces[bucketKey].values()) {
        for (let i = 0; i < day.entries.length; i++) {
          out.push(day.entries[i]!);
        }
      }
    }
    return out;
  }

  private selectDayBuckets(
    since: number | null,
    surface: UsageSurface,
  ): DayBucket[] {
    const sinceDayKey = since !== null ? localDateKey(since) : null;
    const selected: DayBucket[] = [];

    for (const surfaceKey of surfaceBucketsFor(surface)) {
      for (const bucket of this.surfaces[surfaceKey].values()) {
        if (since === null) {
          selected.push(bucket);
          continue;
        }
        if (bucket.date < sinceDayKey! || bucket.maxTimestamp < since) {
          continue;
        }
        if (bucket.date > sinceDayKey! || bucket.minTimestamp >= since) {
          selected.push(bucket);
          continue;
        }
        // Single boundary day straddling `since`: fold only entries >= since.
        const partial = createDayBucket(bucket.date);
        for (let i = 0; i < bucket.entries.length; i++) {
          const entry = bucket.entries[i]!;
          if (entry.timestamp >= since) {
            // Ties must use the same insertion order as complete-day buckets.
            const order = this.requestOrderById.get(entry.requestId)!;
            foldEntryIntoDayBucket(partial, entry, order, false);
          }
        }
        if (partial.dayRequests > 0) {
          selected.push(partial);
        }
      }
    }

    return selected;
  }

  summarize(
    range: UsageRange,
    now: number,
    surface: UsageSurface = "all",
  ): UsageSummary {
    if (this.hasDuplicateRequestIds) {
      return summarizeUsage(
        this.collectEntriesForSurface(surface),
        range,
        now,
        surface,
      );
    }

    const { since } = rangeWindow(range, now);
    const buckets = this.selectDayBuckets(since, surface);

    const totals = blankTotals();
    const durationHistograms: LatencyHistogram[] = [];
    const ttftHistograms: LatencyHistogram[] = [];
    let status429 = 0;
    let status502 = 0;
    let oldestTimestamp = Number.POSITIVE_INFINITY;

    for (const bucket of buckets) {
      mergeTotals(totals, bucket.totals);
      status429 += bucket.status429;
      status502 += bucket.status502;
      if (bucket.minTimestamp < oldestTimestamp) {
        oldestTimestamp = bucket.minTimestamp;
      }
      if (bucket.durations.count > 0) {
        durationHistograms.push(bucket.durations);
        totals.latencySampleCount += bucket.durations.count;
      }
      if (bucket.ttfts.count > 0) {
        ttftHistograms.push(bucket.ttfts);
        totals.ttftSampleCount += bucket.ttfts.count;
      }
    }

    finalizeCoverage(totals);
    totals.p95LatencyMs = computeExactP95(durationHistograms);
    totals.p95TtftMs = computeExactP95(ttftHistograms);
    totals.cacheReadRatio =
      totals.inputTokens === 0
        ? 0
        : totals.cacheReadInputTokens / totals.inputTokens;
    totals.ratio429 = totals.requests === 0 ? 0 : status429 / totals.requests;
    totals.ratio502 = totals.requests === 0 ? 0 : status502 / totals.requests;

    return {
      range,
      surface,
      since,
      generatedAt: now,
      summary: totals,
      days: mergeDayGrid(buckets, range, now, oldestTimestamp),
      models: mergeModels(buckets, totals.totalTokens),
      providers: mergeProviders(buckets, totals.totalTokens),
    };
  }
}
