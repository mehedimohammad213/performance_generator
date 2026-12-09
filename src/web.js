import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { generate, validateMethodWeights } from './generator.js';
import { profiles } from './profiles.js';
import { getCollectionRun, startCollectionRun } from './collection-runs.js';
import { collectionForK6, previewCollection } from './collection-plan.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/report-pdf.js', ['report-pdf.js', 'text/javascript; charset=utf-8']],
  ['/collections.js', ['collections.js', 'text/javascript; charset=utf-8']],
]);
const defaultHttpStatuses = { GET: 200, POST: 201, PUT: 200, PATCH: 200, DELETE: 204, HEAD: 200, OPTIONS: 200 };
const maxVirtualUsers = 1_000_000;

class InputError extends Error {
  constructor(message, field) {
    super(message);
    this.field = field;
  }
}

function parseHeaders(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return {};
  let headers = value;
  try {
    if (typeof value === 'string') headers = JSON.parse(value);
  } catch { /* Report the expected format below. */ }
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new InputError('Enter Headers as a JSON object, for example {"Content-Type": "application/json"}.', 'headers');
  }
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~\da-z-]+$/i.test(name)) {
      throw new InputError('Check the header names. Use names such as Authorization or Content-Type without spaces.', 'headers');
    }
    if (typeof value !== 'string' || /[\r\n]/.test(value)) {
      throw new InputError('The ' + name + ' header needs a quoted string value on one line.', 'headers');
    }
  }
  return headers;
}

function number(value, label, min, max, integer = true) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max ||
      (integer && !Number.isInteger(value))) {
    throw new InputError(label + ' must be between ' + min + ' and ' + max + '.');
  }
  return value;
}

function derivedStages(duration, warmup, peak, profile) {
  const quarter = Math.max(1, Math.floor(duration / 4));
  const parts = {
    stress: [[quarter, warmup], [quarter, peak], [duration - 2 * quarter, peak]],
    spike: [[quarter, warmup], [1, peak], [duration - 2 * quarter - 2, peak], [1, warmup], [quarter, warmup]],
    breakpoint: [[quarter, warmup], [quarter, Math.ceil(peak / 2)], [quarter, Math.ceil(peak * 0.75)], [duration - 3 * quarter, peak]],
  };
  return parts[profile].map(([seconds, target]) => ({ duration: seconds + 's', target }));
}

function explicitStages(profile, baseline, peak, rampUp, hold, rampDown) {
  if (profile === 'spike') {
    const up = Math.max(1, Math.floor(rampUp / 2));
    const jump = Math.max(1, rampUp - up);
    const drop = Math.max(1, Math.floor(rampDown / 2));
    const cool = Math.max(1, rampDown - drop);
    return [
      { duration: up + 's', target: baseline },
      { duration: jump + 's', target: peak },
      { duration: hold + 's', target: peak },
      { duration: drop + 's', target: baseline },
      { duration: cool + 's', target: 0 },
    ];
  }
  if (profile === 'breakpoint') {
    const step = Math.max(1, Math.floor(rampUp / 3));
    const lastClimb = Math.max(1, rampUp - 2 * step);
    const nextTarget = Math.min(baseline + 1, peak);
    return [
      { duration: step + 's', target: Math.max(1, baseline) },
      { duration: step + 's', target: Math.max(nextTarget, Math.ceil(peak / 2)) },
      { duration: lastClimb + 's', target: Math.max(nextTarget, Math.ceil(peak * 0.75)) },
      { duration: hold + 's', target: peak },
      { duration: rampDown + 's', target: 0 },
    ];
  }
  return [
    { duration: rampUp + 's', target: peak },
    { duration: hold + 's', target: peak },
    { duration: rampDown + 's', target: baseline },
  ];
}

function hasTimeline(input) {
  return ['baseline', 'rampUp', 'hold', 'rampDown'].every((key) => input[key] !== undefined && input[key] !== null && input[key] !== '');
}

function allocateVUs(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  const raw = weights.map((weight) => total * weight / sum);
  const floors = raw.map(Math.floor);
  let remainder = total - floors.reduce((a, b) => a + b, 0);
  const order = raw.map((value, index) => ({ index, frac: value - floors[index] }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);
  const result = [...floors];
  for (let i = 0; i < remainder; i++) result[order[i % order.length].index]++;
  const positive = weights.map((weight, index) => weight > 0 ? index : -1).filter((index) => index >= 0);
  if (positive.length && total >= positive.length) {
    for (const index of positive) {
      if (result[index] > 0) continue;
      const donor = result.map((count, i) => ({ i, count }))
        .filter((item) => item.count > 1)
        .sort((a, b) => b.count - a.count)[0];
      if (!donor) break;
      result[donor.i]--;
      result[index]++;
    }
  }
  return result;
}

function scaleStages(stages, share) {
  return stages.map((stage) => ({
    duration: stage.duration,
    target: Math.max(0, Math.round(stage.target * share)),
  }));
}

function scenarioName(path, index, used) {
  const slug = String(path).replace(/^https?:\/\//i, '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'route';
  let name = /^[A-Za-z]/.test(slug) ? slug : 'route_' + slug;
  name = name.slice(0, 40) || 'route' + index;
  let unique = name;
  let suffix = 2;
  while (used.has(unique)) {
    unique = (name.slice(0, 36) + '_' + suffix).slice(0, 40);
    suffix++;
  }
  used.add(unique);
  return unique;
}

function parseRoutes(input, base) {
  const listed = Array.isArray(input.routes) ? input.routes : null;
  if (!listed || listed.length === 0) {
    return [{ path: base.pathname || '/', weight: 100, url: base.href }];
  }
  if (listed.length > 20) throw new InputError('Use at most 20 routes.');
  let total = 0;
  const routes = listed.map((route, index) => {
    if (!route || typeof route !== 'object' || Array.isArray(route)) {
      throw new InputError('Each route needs a path and weight.');
    }
    const path = typeof route.path === 'string' ? route.path.trim() : '';
    if (!path) throw new InputError('Route ' + (index + 1) + ' needs a path.');
    const weight = number(route.weight, 'Route ' + (index + 1) + ' weight', 1, 100);
    total += weight;
    let url;
    try {
      url = /^https?:\/\//i.test(path) ? new URL(path) : new URL(path, base);
    } catch {
      throw new InputError('Route ' + (index + 1) + ' path is invalid.');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new InputError('Route ' + (index + 1) + ' must be HTTP or HTTPS without embedded credentials.');
    }
    return { ...route, path, weight, url: url.href };
  });
  if (total !== 100) throw new InputError('Route weights must add up to 100%.');
  return routes;
}

function buildCase(input, useCollection) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('Enter test settings.');
  const { method, profile } = input;
  if (!Object.hasOwn(profiles, profile)) throw new InputError('Choose a load profile.');
  const p95 = number(input.p95, 'P95 target', 1, 60000);
  const errorRate = number(input.errorRate, 'Maximum failure rate', 0, 100, false);
  const smoke = profile === 'smoke';
  const ramping = profiles[profile].executor === 'ramping-vus';
  const peak = number(input.users, 'Virtual users', 1, maxVirtualUsers);
  let duration;
  let stageList;
  let baseline = 0;
  if (ramping && hasTimeline(input)) {
    baseline = number(input.baseline, 'Baseline VUs', 0, peak);
    const rampUp = number(input.rampUp, 'Ramp up', 1, 3600);
    const hold = number(input.hold, 'Peak hold', 1, 14400);
    const rampDown = number(input.rampDown, 'Ramp down', 1, 3600);
    stageList = explicitStages(profile, baseline, peak, rampUp, hold, rampDown);
    duration = stageList.reduce((sum, stage) => sum + Number.parseInt(stage.duration, 10), 0);
    if (duration < 5 || duration > 14400) throw new InputError('Timeline total must be between 5 and 14400 seconds.');
  } else {
    duration = number(input.duration, 'Duration', smoke ? 1 : 5, 14400);
    if (ramping) {
      baseline = Math.max(1, Math.ceil(peak / 4));
      stageList = derivedStages(duration, baseline, peak, profile);
    }
  }
  const workload = (vus) => {
    if (smoke) return { vus, iterations: Math.max(1, vus), maxDuration: duration + 's', gracefulStop: '10s' };
    if (ramping) return { startVUs: 0, gracefulRampDown: '0s', gracefulStop: '10s', stages: scaleStages(stageList, vus / peak) };
    return { vus, duration: duration + 's', gracefulStop: '10s' };
  };
  const latencyThreshold = 'p(95)<=' + p95;
  const thresholds = {
    http_req_duration: [profile === 'breakpoint'
      ? { threshold: latencyThreshold, abortOnFail: true, delayAbortEval: '2s' } : latencyThreshold],
    perf_transaction_failed: ['rate<=' + errorRate / 100],
  };
  const params = { timeout: '10s', redirects: 0, responseType: 'none' };
  const pace = { name: 'pace', kind: 'sleep', seconds: 0.25 };
  if (useCollection) {
    let collection;
    const methodWeights = input.collectionRun?.methodWeights;
    try {
      collection = collectionForK6(input.collectionRun);
      if (methodWeights !== undefined) {
        validateMethodWeights(methodWeights, collection.selected.map(({ method }) => method));
      }
    } catch (error) {
      throw new InputError(error.message);
    }
    const { title, selected } = collection;
    const usedNames = new Set();
    const steps = selected.map(({ method, name, path, headers, body }, index) => {
      try { parseHeaders(headers); }
      catch (error) { throw new InputError(method + ' ' + name + '. ' + error.message); }
      const ref = '{{vars.requests.' + index + '.';
      return {
        name: scenarioName(method + ' ' + path, index, usedNames), kind: 'http', method,
        url: ref + 'url}}', headers: ref + 'headers}}',
        ...(body !== undefined && { body: ref + 'body}}' }),
        params, continueOnFailure: true,
      };
    });
    const config = {
      name: 'web-collection', vars: { requests: selected }, thresholds,
      scenarios: { collection: {
        profile, workload: workload(peak), steps: smoke ? steps : [...steps, pace],
        ...(methodWeights !== undefined && { methodWeights }),
      } },
    };
    const requests = selected.map(({ method, name, path, url }, index) => ({
      method, name, path, origin: new URL(url).origin, step: steps[index].name,
    }));
    return { config, url: title, duration, requests };
  }
  let base;
  try { base = new URL(input.url); } catch { throw new InputError('Enter an absolute HTTP or HTTPS URL.'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw new InputError('Use an HTTP or HTTPS URL and put credentials in request headers.');
  }
  if (!Object.hasOwn(defaultHttpStatuses, method)) throw new InputError('Choose an HTTP method.');
  const status = number(input.status, 'Expected status', 100, 599);
  const routes = parseRoutes(input, base);
  if (peak < routes.length) {
    throw new InputError('Virtual users must be at least the number of routes so each path gets traffic.');
  }
  const shares = allocateVUs(peak, routes.map((route) => route.weight));
  const headers = parseHeaders(input.headers);
  const acceptsBody = !['GET', 'HEAD'].includes(method);
  if (acceptsBody && input.body != null && typeof input.body !== 'string') {
    throw new InputError('Enter the request Body as text, such as {"example": true} for a JSON API.', 'body');
  }
  const vars = { routes: {} };
  const usedNames = new Set();
  const scenarios = {};
  const configuredRoutes = routes.map((route, index) => {
    const label = 'Route ' + (index + 1);
    const routeMethod = route.method ?? method;
    if (!Object.hasOwn(defaultHttpStatuses, routeMethod)) throw new InputError(label + ' must use a supported HTTP method.');
    const routeStatus = number(route.status ?? (route.method == null ? status : defaultHttpStatuses[routeMethod]),
      label + ' expected status', 100, 599);
    let routeHeaders;
    try { routeHeaders = route.headers === undefined ? headers : parseHeaders(route.headers); }
    catch (error) { throw new InputError(label + ' (' + routeMethod + ' ' + route.path + '). ' + error.message); }
    const routeAcceptsBody = !['GET', 'HEAD'].includes(routeMethod);
    const body = routeAcceptsBody ? route.body ?? (route.method == null ? input.body : undefined) : undefined;
    if (body != null && typeof body !== 'string') throw new InputError(label + ' body must be text.');
    const name = scenarioName(route.path, index, usedNames);
    const vus = shares[index];
    const ref = '{{vars.routes.' + name + '.';
    vars.routes[name] = { url: route.url, headers: routeHeaders, body };
    const request = {
      name: 'request', kind: 'http', method: routeMethod, url: ref + 'url}}', statuses: [routeStatus],
      params,
    };
    if (Object.keys(routeHeaders).length) request.headers = ref + 'headers}}';
    if (body) request.body = ref + 'body}}';
    scenarios[name] = {
      profile,
      workload: workload(vus),
      tags: { route: name, weight: String(route.weight) },
      steps: smoke ? [request] : [request, pace],
    };
    return { path: route.path, weight: route.weight, url: route.url, method: routeMethod, status: routeStatus, vus, scenario: name };
  });
  const config = {
    name: 'web-http',
    vars,
    thresholds,
    scenarios,
  };
  return { config, url: base.href, duration, routes: configuredRoutes };
}

function reply(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readInput(req, limit = 65536) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) {
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk);
  }
  if (bytes > limit) throw new InputError('Keep the test settings under ' + limit / 1024 + ' KB.');
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new InputError('Invalid JSON request.'); }
}

async function execute(script, env, duration, signal) {
  const binary = process.env.K6_BINARY ?? 'k6';
  const args = ['run', '--quiet', '--no-usage-report', '--include-system-env-vars', '--out', 'json=-',
    '--log-output=stderr', '--log-format=raw', script];
  const child = spawn(binary, args, { env, signal, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const exit = new Promise((resolve, reject) => {
    let error;
    child.once('error', (cause) => { error = cause; });
    child.once('close', (code) => error ? reject(error) : resolve(code));
  });
  const [code, metrics, virtualUsers] = await Promise.all([
    exit, readMetrics(child.stdout, duration), readVirtualUsers(child.stderr),
  ]);
  return { code, ...metrics, virtualUsers };
}

async function readVirtualUsers(stream) {
  const users = new Map();
  const prefix = 'PERF_VU_RESULT ';
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.startsWith(prefix)) continue;
    const { vu, scenario, step, status, passed } = JSON.parse(line.slice(prefix.length));
    const user = users.get(vu) ?? { vu, passes: 0, fails: 0, requests: new Map() };
    const key = scenario + '/' + step;
    const request = user.requests.get(key) ?? { scenario, step, passes: 0, fails: 0, outcomes: new Map() };
    const outcomeKey = status + '/' + passed;
    const outcome = request.outcomes.get(outcomeKey) ?? { status, passed, count: 0 };
    user[passed ? 'passes' : 'fails']++;
    request[passed ? 'passes' : 'fails']++;
    outcome.count++;
    request.outcomes.set(outcomeKey, outcome);
    user.requests.set(key, request);
    users.set(vu, user);
  }
  return [...users.values()].sort((a, b) => a.vu - b.vu).map((user) => ({
    ...user,
    requests: [...user.requests.values()].map((request) => ({ ...request, outcomes: [...request.outcomes.values()] })),
  }));
}

async function readMetrics(stream, duration) {
  const groups = new Map();
  const clientErrors = new Map();
  const width = Math.max(1, Math.ceil(duration / 48));
  let first;
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.startsWith('{"metric":"http_req_duration","type":"Point"')) continue;
    const record = JSON.parse(line);
    const status = Number(record.data.tags?.status);
    if (status >= 400 && status < 500) {
      const scenario = record.data.tags?.scenario;
      if (!clientErrors.has(scenario)) clientErrors.set(scenario, new Set());
      clientErrors.get(scenario).add(status);
    }
    const time = Date.parse(record.data.time);
    first ??= time;
    const bucket = Math.max(0, Math.floor((time - first) / 1000 / width));
    const item = groups.get(bucket) ?? { total: 0, count: 0 };
    item.total += record.data.value;
    item.count++;
    groups.set(bucket, item);
  }
  const samples = [...groups.entries()].sort(([a], [b]) => a - b)
    .map(([time, item]) => ({ time: time * width, average: item.total / item.count, count: item.count }));
  return { samples, clientErrors };
}

function requestIssues(clientErrors, settings, { headers, body }) {
  const acceptsBody = !['GET', 'HEAD'].includes(settings.method);
  const missingBody = acceptsBody && !body?.trim();
  const missingHeaders = Object.keys(headers).length === 0;
  const issues = [];
  for (const status of clientErrors) {
    if (status === settings.status) continue;
    let hint;
    if (status === 401 || status === 403) {
      hint = missingHeaders
        ? 'Headers is empty. Add the authorization header or API key required by this endpoint, and check that it grants access.'
        : 'Check the credentials in Headers and confirm they grant access to this endpoint.';
    } else if (status === 415) {
      const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type');
      hint = hasContentType
        ? 'Check that Content-Type in Headers matches the format this endpoint accepts.'
        : 'Add the Content-Type header required by this endpoint, such as application/json for a JSON API.';
      if (missingBody) hint += ' Body is empty. Enter the payload if the endpoint requires one.';
    } else if (status === 411) {
      hint = acceptsBody
        ? 'The endpoint requires a request length. Check the payload in Body and the endpoint’s requirements.'
        : 'The endpoint requires a request length. Check which HTTP method it expects.';
    } else if (status === 400 || status === 422) {
      const empty = [];
      if (missingHeaders) empty.push('Headers');
      if (missingBody) empty.push('Body');
      hint = empty.length
        ? empty.join(' and ') + (empty.length === 1 ? ' is' : ' are') + ' empty. Check which request fields this endpoint requires.'
        : 'Check the required request headers' + (acceptsBody ? ' and Body fields' : '') + ' for this endpoint.';
    }
    if (hint) issues.push('HTTP ' + status + '. ' + hint);
  }
  return issues;
}

async function run(input, signal, useCollection) {
  const { config, url, duration, routes, requests } = buildCase(input, useCollection);
  const directory = await mkdtemp(join(tmpdir(), 'k6-web-'));
  try {
    const source = join(directory, 'case.json');
    const reportPath = join(directory, 'report.json');
    await writeFile(source, JSON.stringify(config));
    const script = await generate(source, join(directory, 'case.js'));
    const { code, samples, clientErrors, virtualUsers } = await execute(script, {
      ...process.env, PERF_REPORT: reportPath, PERF_VU_RESULTS: '1',
    }, duration, signal);
    if (signal.aborted) return null;
    let report;
    try {
      report = JSON.parse(await readFile(reportPath, 'utf8'));
    } catch {
      return { status: 'error', message: 'k6 exited before writing a report. Check your k6 installation and request settings.' };
    }
    const result = code === 0 ? 'passed' : code === 99 ? 'failed' : 'error';
    const summary = { status: result, report, samples, virtualUsers, profile: input.profile, target: url };
    if (requests) {
      return { ...summary, method: [...new Set(requests.map(({ method }) => method))].join(', '), requests };
    }
    const issues = routes.flatMap((route) => {
      const statuses = [...(clientErrors.get(route.scenario) ?? [])].sort((a, b) => a - b);
      const prefix = routes.length > 1 ? route.method + ' ' + route.path + '. ' : '';
      return requestIssues(statuses, route, config.vars.routes[route.scenario]).map((issue) => prefix + issue);
    });
    const method = [...new Set(routes.map((route) => route.method))].join(', ');
    return { ...summary, method, requestIssues: issues, routes };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  }
}

let busy = false;
let busySince = 0;
const host = '127.0.0.1';
const port = Number(process.env.PERF_WEB_PORT ?? 5050);

function busyStatus() {
  return {
    busy,
    busyForMs: busy ? Math.max(0, Date.now() - busySince) : 0,
    startedAt: busy ? busySince : null,
  };
}

const app = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  const port = app.address().port;
  const hosts = [host + ':' + port, 'localhost:' + port];
  if (!hosts.includes(req.headers.host)) return reply(res, 403, { message: 'Open the dashboard on localhost.' });
  const path = req.url.split('?')[0];
  if (req.method === 'GET' && path === '/collections') {
    res.writeHead(302, { Location: '/#collection-drawer', 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (req.method === 'GET' && assets.has(path)) {
    const [name, type] = assets.get(path);
    let content;
    try { content = await readFile(new URL('../web/' + name, import.meta.url)); }
    catch { return reply(res, 500, { message: 'Dashboard asset could not be loaded.' }); }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    return res.end(content);
  }
  if (req.method === 'GET' && (path === '/demo/health' || path === '/demo/home' || path === '/demo/product' || path === '/demo/blog')) {
    return reply(res, 200, { status: 'ready', path });
  }
  if (req.method === 'GET' && path === '/api/status') return reply(res, 200, busyStatus());
  const runMatch = /^\/api\/test-runs\/([\da-f-]+)$/.exec(path);
  if (req.method === 'GET' && runMatch) {
    const result = getCollectionRun(runMatch[1]);
    return result ? reply(res, 200, result) : reply(res, 404, { message: 'Test run not found.' });
  }
  if (req.method !== 'POST' || !['/api/run', '/api/run-collection', '/api/test-runs', '/api/collection-preview'].includes(path)) {
    return reply(res, 404, { message: 'Route not found.' });
  }
  if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
    return reply(res, 403, { message: 'Open and run the test from the local dashboard.' });
  }
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    return reply(res, 415, { message: 'Send test settings as JSON.' });
  }
  if (path === '/api/collection-preview') {
    try {
      const input = await readInput(req, 5 * 1024 * 1024);
      return reply(res, 200, previewCollection(input ?? {}));
    } catch (error) {
      return reply(res, 400, { message: error.message });
    }
  }
  if (busy) {
    return reply(res, 409, {
      code: 'busy',
      message: 'This site is already in use. Please wait a few minutes, then try again.',
      ...busyStatus(),
    });
  }
  busy = true;
  busySince = Date.now();
  const releaseRunner = () => {
    busy = false;
    busySince = 0;
  };
  if (path === '/api/test-runs') {
    try {
      const input = await readInput(req, 5 * 1024 * 1024);
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new InputError('Enter collection run settings.');
      }
      const { runId, done } = startCollectionRun(input);
      void done.finally(releaseRunner);
      reply(res, 202, { runId });
    } catch (error) {
      releaseRunner();
      reply(res, 400, { message: error.message });
    }
    return;
  }
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableFinished) controller.abort(); });
  try {
    const useCollection = path === '/api/run-collection';
    const input = await readInput(req, useCollection ? 5 * 1024 * 1024 : undefined);
    const result = await run(input, controller.signal, useCollection);
    if (!res.destroyed) reply(res, 200, result);
  } catch (error) {
    if (res.destroyed) return;
    const message = error instanceof InputError ? error.message : error.code === 'ENOENT'
      ? 'k6 was not found. Make sure k6 is on your PATH or set K6_BINARY.'
      : 'The local runner could not complete this test.';
    const field = error instanceof InputError ? error.field : undefined;
    reply(res, error instanceof InputError ? 400 : 500, { message, field });
  } finally {
    releaseRunner();
  }
});

app.listen(port, host, () => console.log('ERA InfoTech performance dashboard is running at http://' + host + ':' + app.address().port));
