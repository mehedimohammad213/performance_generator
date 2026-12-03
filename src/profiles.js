const vuStages = (startVUs, stages) => ({
  executor: 'ramping-vus',
  startVUs,
  stages: stages.map(([duration, target]) => ({ duration, target })),
});

export const profiles = {
  smoke: { executor: 'shared-iterations', vus: 1, iterations: 1, maxDuration: '1m' },
  load: { executor: 'constant-vus', vus: 10, duration: '5m' },
  stress: vuStages(0, [['2m', 10], ['3m', 30], ['5m', 30], ['1m', 0]]),
  spike: vuStages(0, [['30s', 5], ['5s', 50], ['1m', 50], ['5s', 5], ['1m', 5], ['30s', 0]]),
  soak: { executor: 'constant-vus', vus: 10, duration: '4h' },
  breakpoint: vuStages(0, [['2m', 10], ['2m', 25], ['2m', 50], ['2m', 100]]),
};

// Maps each objective to the metric families that typically answer its question.
export const objectives = {
  capacity: 'Successful transactions per second, transaction latency, errors, dropped iterations',
  scalability: 'Capacity at each replica count or resource allocation',
  autoscaling: 'Latency and errors during scaling, replica count and recovery time',
  concurrency: 'Successful concurrent operations, latency, errors and invariant checks',
  'data-volume': 'Latency and throughput at each dataset size',
  'resource-efficiency': 'CPU, memory, disk and network at a measured throughput',
  'cold-start': 'First-request latency and time to steady performance',
  cache: 'Latency, hit rate and backend traffic under cold and warm conditions',
  failover: 'Errors, disruption duration and time until the backup is ready',
  recovery: 'Time until health, latency and throughput recover to their targets',
  'dependency-degradation': 'Errors and latency while a dependency is slow or unavailable',
  backpressure: 'Rejections, producer/consumer throughput, queue depth and dropped iterations',
  'reconnect-storm': 'Reconnect success, connection latency and message delivery',
  'multi-tenant-isolation': 'Latency and errors per tenant under competing workloads',
  api: 'Request latency, throughput and errors',
  browser: 'Web Vitals and browser journey duration',
  hybrid: 'Browser metrics and API metrics under concurrent load',
  'end-to-end': 'Time from initiation to the final business outcome',
  batch: 'Completion latency, records processed per second and foreground latency',
  'queue-stream': 'Delivery latency, drain time and backlog',
  'real-time-iot': 'Connection latency, message delivery time and missing messages',
  'database-storage': 'Operation latency, I/O throughput and contention signals',
  'file-transfer': 'Request time, bytes sent and received, latency by file size',
  'geographic-network': 'Latency and errors across regions or network conditions',
  baseline: 'Repeatable latency, error and throughput reference',
  regression: 'Metric changes relative to a reference run',
  'configuration-comparison': 'Metric changes across settings or environments',
};
