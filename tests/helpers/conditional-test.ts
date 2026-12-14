import { describe, test } from "bun:test";

// Environment-inapplicable tests are omitted rather than registered as skips:
// the preflight zero-skip gate means "no runnable check was skipped", while
// cross-platform CI covers the platforms where those checks are applicable.
// Capability-dependent conditions must also have a positive CI lane contract in
// tests/capability-contract.test.ts; platform-inapplicability alone may omit a
// check, but an unexpected missing runner capability must fail loudly there.
type TestArguments = Parameters<typeof test>;
type DescribeArguments = Parameters<typeof describe>;

export function testUnless(condition: boolean, ...args: TestArguments): void {
  if (!condition) test(...args);
}

export function describeUnless(
  condition: boolean,
  ...args: DescribeArguments
): void {
  if (!condition) describe(...args);
}
