const transactionDuration = new Trend('perf_transaction_duration', true);
const transactionFailed = new Rate('perf_transaction_failed');
const transactionSuccesses = new Counter('perf_transaction_successes');
const stepDuration = new Trend('perf_step_duration', true);
const stepFailed = new Rate('perf_step_failed');

function at(value, path) {
  if (path === '') return value;
  return path.split('.').reduce((current, key) =>
    current != null && Object.hasOwn(current, key) ? current[key] : undefined, value);
}

function interpolate(value, context) {
  if (typeof value === 'string') {
    const resolveToken = (key) => {
      const result = at(context, key.trim());
      if (result === undefined) throw new Error('Missing template value: ' + key.trim());
      return result;
    };
    const whole = value.match(/^\{\{([^{}]+)\}\}$/);
    if (whole) return resolveToken(whole[1]);
    return value.replace(/\{\{([^{}]+)\}\}/g, (_, key) => String(resolveToken(key)));
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, context));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolate(item, context)]));
  }
  return value;
}

function equal(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

const predicates = {
  eq: (a, b) => a !== undefined && equal(a, b),
  ne: (a, b) => a !== undefined && !equal(a, b),
  exists: (a) => a !== undefined,
  absent: (a) => a === undefined,
  contains: (a, b) => (typeof a === 'string' || Array.isArray(a)) && a.includes(b),
  gt: (a, b) => Number.isFinite(a) && Number.isFinite(b) && a > b,
  gte: (a, b) => Number.isFinite(a) && Number.isFinite(b) && a >= b,
  lt: (a, b) => Number.isFinite(a) && Number.isFinite(b) && a < b,
  lte: (a, b) => Number.isFinite(a) && Number.isFinite(b) && a <= b,
};

function matches(result, rule) {
  return predicates[rule.op ?? 'eq'](at(result, rule.path), rule.value);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function httpRequest(step, tags) {
  const headers = { ...step.params?.headers, ...step.headers };
  const params = { ...step.params, headers, tags: { ...step.params?.tags, ...tags, name: tags.step } };
  let body = step.body ?? null;
  if (Object.hasOwn(step, 'json')) {
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
    body = JSON.stringify(step.json);
  }
  if (step.upload) {
    const file = inputFiles.get(step.upload.file);
    if (file === undefined) throw new Error('Undeclared upload file');
    body = step.upload.field
      ? { ...step.upload.fields, [step.upload.field]: http.file(file, step.upload.filename, step.upload.contentType) }
      : file;
  }
  if (step.statuses) params.responseCallback = http.expectedStatuses(...step.statuses);
  const req = http.request(step.method ?? 'GET', step.url, body, params);
  const ok = step.statuses ? step.statuses.includes(req.status) : req.status >= 200 && req.status < 400;
  const json = typeof req.body === 'string' && (step.parseJson || req.headers['Content-Type']?.includes('json'))
    ? parseJson(req.body) : undefined;
  const contentLength = Number(req.headers['Content-Length'] ?? req.headers['content-length']);
  const bytes = Number.isFinite(contentLength) ? contentLength
    : req.body instanceof ArrayBuffer ? req.body.byteLength
    : ArrayBuffer.isView(req.body) ? req.body.byteLength
    : typeof req.body === 'string' ? req.body.length
    : Array.isArray(req.body) ? req.body.length
    : req.body == null ? 0 : undefined;
  return { ok, status: req.status, headers: req.headers, body: req.body, json, bytes, duration: req.timings.duration };
}

function poll(step, tags) {
  const deadline = Date.now() + (step.timeoutMs ?? 10000);
  let attempts = 0;
  let result;
  do {
    const remaining = Math.max(1, deadline - Date.now());
    const params = { ...step.params, timeout: Math.min(step.requestTimeoutMs ?? remaining, remaining) + 'ms' };
    result = httpRequest({ ...step, params }, tags);
    attempts++;
    if (result.ok && step.expect.every((rule) => matches(result, rule))) return { ...result, attempts };
    const pause = Math.min(step.intervalMs ?? 250, deadline - Date.now());
    if (pause > 0) sleep(pause / 1000);
  } while (Date.now() < deadline);
  return { ...result, attempts, ok: false };
}

async function browserJourney(step) {
  const page = await browser.newPage(step.pageOptions);
  const result = { ok: true, values: {} };
  try {
    for (const action of step.actions) {
      if (action.do === 'goto') {
        const response = await page.goto(action.url, action.options);
        result.status = response?.status();
        result.ok &&= result.status >= 200 && result.status < 400;
        continue;
      }
      const locator = page.locator(action.selector);
      if (action.do === 'fill' || action.do === 'press') {
        await locator[action.do](action.value, action.options);
      } else if (action.do === 'text') {
        result.values[action.saveAs ?? action.selector] = await locator.textContent(action.options);
      } else {
        await locator[action.do](action.options);
      }
    }
    return result;
  } finally {
    await page.close();
  }
}

function websocketSession(step, tags) {
  let received;
  let error = false;
  let receivedAt;
  const started = Date.now();
  const response = ws.connect(step.url, { ...step.params, headers: step.headers, tags }, (socket) => {
    socket.on('error', () => { error = true; });
    socket.on('open', () => {
      if (Object.hasOwn(step, 'send')) {
        socket.send(typeof step.send === 'string' ? step.send : JSON.stringify(step.send));
      }
      if (!step.waitForMessage) socket.close();
    });
    socket.on('message', (message) => {
      received = message;
      receivedAt = Date.now();
      if (step.waitForMessage) socket.close();
    });
    socket.setTimeout(() => socket.close(), step.timeoutMs ?? 5000);
  });
  return {
    ok: response?.status === 101 && !error && (!step.waitForMessage || received !== undefined),
    status: response?.status,
    body: received,
    json: parseJson(received),
    messageMs: receivedAt === undefined ? undefined : receivedAt - started,
  };
}

async function grpcCall(step, tags) {
  const client = grpcClients[step.client];
  client.connect(step.address, step.connect);
  try {
    const response = await client.asyncInvoke(step.rpc, step.message ?? {}, { ...step.params, tags });
    return {
      ok: (step.statuses ?? [grpc.StatusOK]).includes(response.status),
      status: response.status,
      json: response.message,
      headers: response.headers,
    };
  } finally {
    client.close();
  }
}

const handlers = {
  http: httpRequest,
  poll,
  browser: browserJourney,
  websocket: websocketSession,
  grpc: grpcCall,
  adapter: (step, tags, context) => adapters[step.adapter](step.input, { tags, ...context }),
  sleep: (step) => { sleep(step.seconds); return { ok: true }; },
};

async function runSteps(steps, context, tags) {
  for (const template of steps) {
    const stepTags = { ...tags, step: template.name, kind: template.kind };
    const started = Date.now();
    let passed = false;
    let status;
    let duration;
    let bytes;
    try {
      const step = interpolate(template, context);
      const result = await handlers[step.kind](step, stepTags, context);
      status = result?.status;
      duration = result?.duration;
      bytes = result?.bytes;
      passed = check(result, { [step.name + ' succeeded']: (item) => item?.ok === true }, stepTags);
      for (const [index, rule] of (step.expect ?? []).entries()) {
        const matched = check(result, { [step.name + ' assertion ' + (index + 1)]: (item) => matches(item, rule) }, stepTags);
        passed = matched && passed;
      }
      if (result) context.steps[step.name] = result;
      for (const [name, path] of Object.entries(step.sample ?? {})) {
        const value = at(result, path);
        const valid = check(value, { [step.name + ' sampled ' + name]: Number.isFinite }, stepTags);
        passed = valid && passed;
        if (valid) sampleMetrics.get(name).add(value, stepTags);
      }
    } catch {
      // Runtime exceptions can include URLs, headers or other interpolated secrets.
      check(false, { [template.name + ' runtime error']: Boolean }, stepTags);
      passed = false;
    } finally {
      stepDuration.add(Date.now() - started, stepTags);
      stepFailed.add(!passed, stepTags);
    }
    if (__ENV.PERF_VU_RESULTS === '1' && template.kind === 'http' && context.run.vu !== undefined) {
      const { vu, scenario } = context.run;
      console.log('PERF_VU_RESULT ' + JSON.stringify({
        vu, scenario, step: template.name, status: status ?? null, passed,
        duration: Number.isFinite(duration) ? duration : null,
        bytes: Number.isFinite(bytes) ? bytes : null,
      }));
    }
    if (!passed && !template.continueOnFailure) return false;
    if (!passed) context.failed = true;
  }
  return !context.failed;
}

function makeContext(data, run) {
  const rows = config.data;
  const row = Array.isArray(rows) && rows.length ? rows[run.iteration % rows.length] : {};
  return { env: __ENV, vars: config.vars ?? {}, setup: data ?? {}, row, run, steps: Object.create(null) };
}

function buildMethodSchedule(steps, weights) {
  const groups = new Map(Object.entries(weights).map(([method, weight]) =>
    [method, { weight, score: 0, count: 0, requests: [] }]));
  const delays = [];
  for (const step of steps) {
    if (step.kind === 'http') groups.get(step.method ?? 'GET').requests.push(step);
    else delays.push(step);
  }
  const total = [...groups.values()].reduce((sum, group) => sum + group.weight, 0);
  const schedule = [];
  // Spread each method's requests across the cycle using smooth weighted round robin.
  for (let index = 0; index < total; index++) {
    let next;
    for (const group of groups.values()) {
      group.score += group.weight;
      if (!next || group.score > next.score) next = group;
    }
    next.score -= total;
    schedule.push({ group: next, offset: next.count++ });
  }
  return { schedule, delays };
}

const methodSchedules = new Map(Object.entries(config.scenarios)
  .filter(([, scenario]) => scenario.methodWeights)
  .map(([name, { steps, methodWeights }]) => [name, buildMethodSchedule(steps, methodWeights)]));

function scenarioSteps(name, iteration) {
  const mix = methodSchedules.get(name);
  if (!mix) return config.scenarios[name].steps;
  const { schedule, delays } = mix;
  const { group, offset } = schedule[iteration % schedule.length];
  const occurrence = Math.floor(iteration / schedule.length) * group.count + offset;
  return [group.requests[occurrence % group.requests.length], ...delays];
}

async function runScenario(name, data) {
  const context = makeContext(data, {
    id: __ENV.PERF_RUN_ID ?? 'local',
    scenario: name,
    iteration: execution.scenario.iterationInTest,
    vu: execution.vu.idInTest,
  });
  const started = Date.now();
  const tags = { workflow: name };
  const passed = await runSteps(scenarioSteps(name, context.run.iteration), context, tags);
  transactionDuration.add(Date.now() - started, tags);
  transactionFailed.add(!passed, tags);
  transactionSuccesses.add(passed ? 1 : 0, tags);
}

async function runLifecycle(steps, data, phase) {
  const context = makeContext(data, { iteration: 0, scenario: phase });
  if (!await runSteps(steps, context, { phase })) throw new Error(phase + ' failed');
  return context.steps;
}

export function handleSummary(data) {
  const metrics = Object.fromEntries(Object.entries(data.metrics).map(([name, metric]) => [name, metric.values]));
  const names = ['perf_transaction_duration', 'perf_transaction_failed', 'perf_transaction_successes', 'dropped_iterations'];
  const headline = Object.fromEntries(names.filter((name) => metrics[name]).map((name) => [name, metrics[name]]));
  const thresholdFailures = Object.entries(data.metrics).flatMap(([name, metric]) =>
    Object.entries(metric.thresholds ?? {}).filter(([, result]) => !result.ok).map(([threshold]) => name + ': ' + threshold));
  const report = {
    case: config.name,
    scenarios: Object.keys(config.scenarios),
    durationMs: data.state.testRunDurationMs,
    metrics,
    thresholdFailures,
    checks: data.root_group,
  };
  return {
    stdout: JSON.stringify({ case: config.name, metrics: headline, thresholdFailures }, null, 2) + '\n',
    ...(__ENV.PERF_REPORT ? { [__ENV.PERF_REPORT]: JSON.stringify(report, null, 2) + '\n' } : {}),
  };
}
