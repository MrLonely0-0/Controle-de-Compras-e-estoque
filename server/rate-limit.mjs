const DEFAULT_MAX_ENTRIES = 10_000;

export function consumeWindowAttempt(
  buckets,
  key,
  { limit, windowMs, maxEntries = DEFAULT_MAX_ENTRIES, now = Date.now() },
) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
  if (!Number.isFinite(windowMs) || windowMs <= 0) throw new RangeError("windowMs must be positive");
  if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new RangeError("maxEntries must be a positive integer");

  const bucketKey = String(key);
  let bucket = buckets.get(bucketKey);
  if (!bucket || bucket.until <= now) bucket = { count: 0, until: now + windowMs };
  bucket.count += 1;

  // Keep the map bounded and use access order so active clients aren't evicted first.
  if (buckets.has(bucketKey)) buckets.delete(bucketKey);
  else if (buckets.size >= maxEntries) buckets.delete(buckets.keys().next().value);
  buckets.set(bucketKey, bucket);

  return {
    allowed: bucket.count <= limit,
    firstBlocked: bucket.count === limit + 1,
    remaining: Math.max(0, limit - bucket.count),
    until: bucket.until,
  };
}

export function pruneExpiredBuckets(buckets, now = Date.now()) {
  let removed = 0;
  for (const [key, bucket] of buckets) {
    if (bucket.until <= now) {
      buckets.delete(key);
      removed += 1;
    }
  }
  return removed;
}
