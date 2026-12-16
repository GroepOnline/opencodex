function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => jsonEqual(value, right[index]))
    );
  }
  if (isPlainObject(left) || isPlainObject(right)) {
    if (!isPlainObject(left) || !isPlainObject(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]),
      )
    );
  }
  return false;
}

const NO_CHANGE = Symbol("no-change");

function mergePatchValue(current: unknown, desired: unknown): unknown {
  if (isPlainObject(current) && isPlainObject(desired)) {
    const patch: Record<string, unknown> = {};
    for (const [key, desiredValue] of Object.entries(desired)) {
      const valuePatch = mergePatchValue(current[key], desiredValue);
      if (valuePatch !== NO_CHANGE) patch[key] = valuePatch;
    }
    for (const key of Object.keys(current)) {
      if (!Object.hasOwn(desired, key)) patch[key] = null;
    }
    return Object.keys(patch).length === 0 ? NO_CHANGE : patch;
  }
  return jsonEqual(current, desired) ? NO_CHANGE : desired;
}

export function buildConfigMergePatch(
  currentConfig: unknown,
  desiredConfig: unknown,
): Record<string, unknown> {
  if (!isPlainObject(desiredConfig)) {
    throw new TypeError("desired config must be an object");
  }
  if (!isPlainObject(currentConfig)) {
    return desiredConfig;
  }
  const patch = mergePatchValue(currentConfig, desiredConfig);
  return isPlainObject(patch) ? patch : {};
}
