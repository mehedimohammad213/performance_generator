import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { generate } from './generator.js';
import { profiles } from './profiles.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);
const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

class InputError extends Error {}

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
    return [
      { duration: step + 's', target: Math.max(1, baseline) },
      { duration: step + 's', target: Math.max(baseline + 1, Math.ceil(peak / 2)) },
      { duration: lastClimb + 's', target: Math.max(baseline + 1, Math.ceil(peak * 0.75)) },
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

function buildCase(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('Enter test settings.');
  const { method, profile } = input;
  let url;
  try { url = new URL(input.url); } catch { throw new InputError('Enter an absolute HTTP or HTTPS URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new InputError('Use an HTTP or HTTPS URL and put credentials in request headers.');
  }
  if (!methods.includes(method)) throw new InputError('Choose an HTTP method.');
  if (!Object.hasOwn(profiles, profile)) throw new InputError('Choose a load profile.');
  const p95 = number(input.p95, 'P95 target', 1, 60000);
  const errorRate = number(input.errorRate, 'Maximum failure rate', 0, 100, false);
  const status = number(input.status, 'Expected status', 100, 599);
  const smoke = profile === 'smoke';
  const ramping = profiles[profile].executor === 'ramping-vus';
  const peak = number(input.users, 'Virtual users', 1, 100);
  let duration;
  let stageList;
  if (ramping && hasTimeline(input)) {
    const baseline = number(input.baseline, 'Baseline VUs', 0, peak);
    const rampUp = number(input.rampUp, 'Ramp up', 1, 3600);
    const hold = number(input.hold, 'Peak hold', 1, 14400);
    const rampDown = number(input.rampDown, 'Ramp down', 1, 3600);
    stageList = explicitStages(profile, baseline, peak, rampUp, hold, rampDown);
    duration = stageList.reduce((sum, stage) => sum + Number.parseInt(stage.duration, 10), 0);
    if (duration < 5 || duration > 14400) throw new InputError('Timeline total must be between 5 and 14400 seconds.');
  } else {
    duration = number(input.duration, 'Duration', smoke ? 1 : 5, 14400);
    if (ramping) stageList = derivedStages(duration, Math.max(1, Math.ceil(peak / 4)), peak, profile);
  }
  const request = {
    name: 'request', kind: 'http', method, url: '{{env.WEB_TARGET}}', statuses: [status],
    params: { timeout: '10s', redirects: 0, responseType: 'none' },
  };
  let headers;
  try {
    headers = input.headers ? JSON.parse(input.headers) : {};
    if (!headers || typeof headers !== 'object' || Array.isArray(headers) ||
        !Object.entries(headers).every(([key, value]) => /^[!#$%&'*+.^_`|~\da-z-]+$/i.test(key) &&
          typeof value === 'string' && !/[\r\n]/.test(value))) throw new Error();
  } catch { throw new InputError('Headers must be a JSON object with string values.'); }
  if (Object.keys(headers).length) request.headers = '{{vars.requestHeaders}}';
  if (typeof input.body === 'string' && input.body.length && !['GET', 'HEAD'].includes(method)) {
    request.body = '{{vars.requestBody}}';
  }
  const workload = smoke
    ? { vus: peak, iterations: peak, maxDuration: duration + 's', gracefulStop: '10s' }
    : ramping
      ? { startVUs: 0, gracefulRampDown: '0s', gracefulStop: '10s', stages: stageList }
      : { vus: peak, duration: duration + 's', gracefulStop: '10s' };
  const latencyThreshold = 'p(95)<=' + p95;
  const config = {
    name: 'web-http',
    vars: { requestHeaders: headers, requestBody: input.body },
    thresholds: {
      http_req_duration: [profile === 'breakpoint'
        ? { threshold: latencyThreshold, abortOnFail: true, delayAbortEval: '2s' } : latencyThreshold],
      perf_transaction_failed: ['rate<=' + errorRate / 100],
    },
    scenarios: { http: { profile, workload, steps: smoke ? [request] : [request, { name: 'pace', kind: 'sleep', seconds: 0.25 }] } },
  };
  return { config, url: url.href, duration };
}

function reply(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readInput(req) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 65536) {
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk);
  }
  if (bytes > 65536) throw new InputError('Keep the test settings under 64 KB.');
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new InputError('Invalid JSON request.'); }
}

async function execute(script, env, duration, signal) {
  const binary = process.env.K6_BINARY ?? 'k6';
  const args = ['run', '--quiet', '--no-usage-report', '--include-system-env-vars', '--out', 'json=-', script];
  const child = spawn(binary, args, { env, signal, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const exit = new Promise((resolve, reject) => {
    let error;
    child.once('error', (cause) => { error = cause; });
    child.once('close', (code) => error ? reject(error) : resolve(code));
  });
  const [code, samples] = await Promise.all([exit, series(child.stdout, duration)]);
  return { code, samples };
}

async function series(stream, duration) {
  const groups = new Map();
  const width = Math.max(1, Math.ceil(duration / 48));
  let first;
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.startsWith('{"metric":"http_req_duration","type":"Point"')) continue;
    const record = JSON.parse(line);
    const time = Date.parse(record.data.time);
    first ??= time;
    const bucket = Math.max(0, Math.floor((time - first) / 1000 / width));
    const item = groups.get(bucket) ?? { total: 0, count: 0 };
    item.total += record.data.value;
    item.count++;
    groups.set(bucket, item);
  }
  return [...groups.entries()].sort(([a], [b]) => a - b)
    .map(([time, item]) => ({ time: time * width, average: item.total / item.count, count: item.count }));
}

async function run(input, signal) {
  const { config, url, duration } = buildCase(input);
  const directory = await mkdtemp(join(tmpdir(), 'k6-web-'));
  try {
    const source = join(directory, 'case.json');
    const reportPath = join(directory, 'report.json');
    await writeFile(source, JSON.stringify(config));
    const script = await generate(source, join(directory, 'case.js'));
    const { code, samples } = await execute(script, {
      ...process.env, WEB_TARGET: url, PERF_REPORT: reportPath,
    }, duration, signal);
    if (signal.aborted) return null;
    let report;
    try {
      report = JSON.parse(await readFile(reportPath, 'utf8'));
    } catch {
      return { status: 'error', message: 'k6 exited before writing a report. Check your k6 installation and request settings.' };
    }
    const result = code === 0 ? 'passed' : code === 99 ? 'failed' : 'error';
    return { status: result, report, samples, profile: input.profile, target: url, method: input.method };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  }
}

let busy = false;
const host = '127.0.0.1';
const port = Number(process.env.PERF_WEB_PORT ?? 4173);
const app = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  const port = app.address().port;
  const hosts = [host + ':' + port, 'localhost:' + port];
  if (!hosts.includes(req.headers.host)) return reply(res, 403, { message: 'Open the dashboard on localhost.' });
  const path = req.url.split('?')[0];
  if (req.method === 'GET' && assets.has(path)) {
    const [name, type] = assets.get(path);
    let content;
    try { content = await readFile(new URL('../web/' + name, import.meta.url)); }
    catch { return reply(res, 500, { message: 'Dashboard asset could not be loaded.' }); }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    return res.end(content);
  }
  if (req.method === 'GET' && path === '/demo/health') return reply(res, 200, { status: 'ready' });
  if (req.method !== 'POST' || path !== '/api/run') return reply(res, 404, { message: 'Route not found.' });
  if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
    return reply(res, 403, { message: 'Open and run the test from the local dashboard.' });
  }
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    return reply(res, 415, { message: 'Send test settings as JSON.' });
  }
  if (busy) return reply(res, 409, { message: 'Another run is in progress.' });
  busy = true;
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableFinished) controller.abort(); });
  try {
    const input = await readInput(req);
    const result = await run(input, controller.signal);
    if (!res.destroyed) reply(res, 200, result);
  } catch (error) {
    if (res.destroyed) return;
    const message = error instanceof InputError ? error.message : error.code === 'ENOENT'
      ? 'k6 was not found. Make sure k6 is on your PATH or set K6_BINARY.'
      : 'The local runner could not complete this test.';
    reply(res, error instanceof InputError ? 400 : 500, { message });
  } finally {
    busy = false;
  }
});

app.listen(port, host, () => console.log('k6 Workbench is running at http://' + host + ':' + app.address().port));
