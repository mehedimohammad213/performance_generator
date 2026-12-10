const defaultRules = [
  { metric: 'perf_transaction_duration', stat: 'p(95)', direction: 'lower', relative: 0.1, absolute: 10 },
  { metric: 'perf_transaction_failed', stat: 'rate', direction: 'lower', absolute: 0.005 },
  { metric: 'perf_transaction_successes', stat: 'rate', direction: 'higher', relative: 0.1 },
];

export function compare(baseline, candidate, rules = defaultRules) {
  if (!baseline?.metrics || !candidate?.metrics || !Array.isArray(rules) || !rules.length) {
    throw new Error('Compare requires two performance reports and at least one comparison rule');
  }
  const results = rules.map(({ metric, stat, direction, relative = 0, absolute = 0 }) => {
    if (!metric || !stat || !['lower', 'higher'].includes(direction) ||
        ![relative, absolute].every((value) => Number.isFinite(value) && value >= 0)) {
      throw new Error('A comparison rule needs metric, stat, direction and nonnegative tolerances');
    }
    const before = baseline.metrics[metric]?.[stat];
    const after = candidate.metrics[metric]?.[stat];
    if (!Number.isFinite(before) || !Number.isFinite(after)) {
      return { metric, stat, passed: false, reason: 'Metric or statistic missing' };
    }
    const allowance = Math.max(Math.abs(before) * relative, absolute);
    const delta = after - before;
    const passed = (direction === 'lower' ? delta : -delta) <= allowance + Number.EPSILON;
    return { metric, stat, baseline: before, candidate: after, delta, allowance, passed };
  });
  return { passed: results.every((result) => result.passed), results };
}
