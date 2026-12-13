import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fixture, grpcFixture } from '../examples/local-server.js';
import { compare } from '../src/compare.js';
import { generate } from '../src/generator.js';
import { profiles } from '../src/profiles.js';
import { collectionForK6 } from '../../web/backend/collection-plan.js';
import { mqttFixture } from './mqtt-fixture.js';

const exec = promisify(execFile);
const binary = process.env.K6_BINARY ?? 'k6';
let k6Available;
try {
  execFileSync(binary, ['version'], { stdio: 'ignore' });
  k6Available = true;
} catch {
  k6Available = false;
}

async function temp(t) {
  const directory = await mkdtemp(join(tmpdir(), 'perf-generator-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

async function run(t, casePath, env, settings) {
  const directory = await temp(t);
  const report = join(directory, 'report.json');
  const script = await generate(casePath, join(directory, 'generated.js'), settings);
  const result = await exec(binary, ['run', '--quiet', '--no-usage-report', script], {
    env: { ...process.env, ...env, PERF_REPORT: report }, timeout: 35000,
  });
  return { result, report: JSON.parse(await readFile(report, 'utf8')) };
}

test('generates every load profile and validates scripts with k6 when installed', async (t) => {
  const directory = await temp(t);
  for (const profile of Object.keys(profiles)) {
    const script = await generate('k6/examples/commerce.json', join(directory, profile + '.js'), {
      scenario: 'checkout', profile,
    });
    const code = await readFile(script, 'utf8');
    assert.match(code, new RegExp(profiles[profile].executor));
    if (k6Available) await exec(binary, ['inspect', script]);
  }
});

test('collection runner executes selected methods and requests in collection order', { timeout: 20000 }, async (t) => {
  const calls = [];
  const target = await listen(t, createServer((req, res) => {
    calls.push([req.method, req.url]);
    const status = req.method === 'POST' ? 201 : req.headers['x-ready'] === 'yes' ? 404 : 401;
    res.writeHead(status).end();
  }));
  const dashboard = spawn(process.execPath, ['web/backend/web.js'], {
    env: { ...process.env, PERF_WEB_PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  t.after(() => dashboard.kill());
  const lines = createInterface({ input: dashboard.stdout });
  const [startup] = await once(lines, 'line', { signal: t.signal });
  const base = startup.match(/http:\/\/\S+$/)[0];
  const page = await fetch(base, { signal: t.signal });
  const html = await page.text();
  assert.match(html, /id="open-collection"[^>]*>Test runner<\/button>\s*<button[^>]*id="open-test-types"/);
  assert.match(html, /<dialog[^>]*id="collection-drawer"/);
  const legacy = await fetch(base + '/collections', { redirect: 'manual', signal: t.signal });
  assert.equal(legacy.headers.get('location'), '/#collection-drawer');
  const tests = (...exec) => [{ listen: 'test', script: { exec } }];
  const item = (method, path, ...script) => ({
    name: path,
    request: { method, url: '{{baseUrl}}/' + path, header: [{ key: 'X-Ready', value: '{{ready}}' }] },
    event: tests(...script),
  });
  const collection = {
    info: { name: 'Mixed selection', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: [
      { name: 'Setup', item: [item('POST', 'setup',
        'pm.test("created", () => pm.response.to.have.status(201));',
        'pm.environment.set("ready", "yes");')] },
      item('DELETE', 'cleanup'),
      item('GET', 'excluded'),
      item('GET', 'lookup', 'pm.test("found", () => pm.response.to.have.status(200));'),
    ],
  };
  const environment = { values: [{ key: 'baseUrl', value: 'http://127.0.0.1:' + target, enabled: true }] };
  const previewInput = structuredClone(collection);
  previewInput.variable = [{ key: 'baseUrl', value: 'https://example.com' }];
  previewInput.item[3].request.url = {
    host: ['{{baseUrl}}'], path: ['lookup', ':id'], variable: [{ key: 'id', value: '42' }],
    query: [{ key: 'limit', value: '5' }, { key: 'ignored', value: '1', disabled: true }],
  };
  const previewResponse = await fetch(base + '/api/collection-preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ collection: previewInput, environment }), signal: t.signal,
  });
  assert.equal(previewResponse.status, 200);
  const { requests } = await previewResponse.json();
  assert.equal(requests.length, 4);
  assert.equal(requests[0].baseUrl, environment.values[0].value);
  assert.equal(requests[3].route, '/lookup/42?limit=5');
  assert.deepEqual(calls, []);
  const submit = (requestIds) => fetch(base + '/api/test-runs', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ collection, environment, methods: ['GET', 'POST'], requestIds }), signal: t.signal,
  });
  assert.equal((await submit(['1'])).status, 400);
  const response = await submit(['3', '0.0']);
  assert.equal(response.status, 202);
  const { runId } = await response.json();
  let run;
  do {
    run = await (await fetch(base + '/api/test-runs/' + runId, { signal: t.signal })).json();
    if (run.status === 'running') await new Promise((resolve) => setTimeout(resolve, 50));
  } while (run.status === 'running');
  assert.deepEqual(calls, [['POST', '/setup'], ['GET', '/lookup']]);
  assert.equal(run.status, 'failed');
  assert.equal(run.results[0].passed, 1);
  assert.equal(run.results[1].httpStatus, 404);
  assert.equal(run.results[1].failed, 1);
  assert.equal(run.results[1].issues.length, 1);
  assert.match(run.results[1].issues[0], /found.*200.*404/);
  assert.ok(Number.isFinite(run.results[0].responseTime));
  assert.ok(Number.isFinite(run.results[0].responseSize));
});

test('dashboard CLI previews a Postman environment and saves selected assertion results', { timeout: 20000 }, async (t) => {
  const port = await listen(t, fixture());
  const directory = await temp(t);
  const environment = join(directory, 'environment.json');
  const report = join(directory, 'reports', 'postman.json');
  await writeFile(environment, JSON.stringify({ values: [{ key: 'baseUrl', value: 'http://127.0.0.1:' + port }] }));
  const args = ['k6/examples/demo.postman_collection.json', '--environment', environment];
  const cli = (command, options = []) => exec(process.execPath, ['web/backend/dashboard-cli.js', command, ...args, ...options]);

  const { requests } = JSON.parse((await cli('preview')).stdout);
  assert.equal(requests[0].endpoint, 'http://127.0.0.1:' + port + '/ready');
  const { stdout } = await cli('postman', ['--methods', 'GET,POST', '--requests', '1.1,0', '--report', report]);
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.results.map(({ id, httpStatus }) => [id, httpStatus]), [['0', 200], ['1.1', 201]]);
  assert.equal(await readFile(report, 'utf8'), stdout);
});

test('dashboard CLI runs route and weighted collection settings and exports reports', { skip: !k6Available, timeout: 20000 }, async (t) => {
  const port = await listen(t, fixture());
  const directory = await temp(t);
  const file = join(directory, 'settings.json');
  const report = join(directory, 'reports', 'run.json');
  const pdf = join(directory, 'reports', 'run.pdf');
  const target = 'http://127.0.0.1:' + port;
  const routes = JSON.parse(await readFile('k6/examples/dashboard-routes.json', 'utf8'));
  await writeFile(file, JSON.stringify({ ...routes, url: target }));

  const args = ['web/backend/dashboard-cli.js', 'run', file, '--report', report];
  const first = await exec(process.execPath, [...args, '--pdf', pdf]);
  const result = JSON.parse(first.stdout);
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.routes.map(({ method, status }) => [method, status]), [['GET', 200], ['POST', 201]]);
  assert.equal(result.virtualUsers.length, 2);
  assert.equal(await readFile(report, 'utf8'), first.stdout);
  assert.match(await readFile(pdf, 'latin1'), /^%PDF-1\.4/);

  const collection = JSON.parse(await readFile('k6/examples/dashboard-collection.json', 'utf8'));
  await writeFile(join(directory, 'environment.json'), JSON.stringify({ values: [{ key: 'baseUrl', value: target }] }));
  await writeFile(file, JSON.stringify({
    ...collection,
    collectionRun: {
      ...collection.collectionRun,
      collectionFile: resolve('k6/examples/demo.postman_collection.json'),
      environmentFile: 'environment.json',
    },
  }));
  const weighted = JSON.parse((await exec(process.execPath, args)).stdout);
  assert.equal(weighted.status, 'passed');
  assert.deepEqual(weighted.requests.map(({ method, origin }) => [method, origin]), [['GET', target], ['POST', target]]);
  assert.ok(weighted.samples.length > 0);
});

test('dashboard identifies unexpected HTTP responses and reports results for 50 virtual users', { skip: !k6Available, timeout: 20000 }, async (t) => {
  let loadRequests = 0;
  const target = await listen(t, createServer(async (req, res) => {
    if (req.url === '/load') {
      res.writeHead(++loadRequests % 2 ? 200 : 503).end();
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(200).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    res.writeHead(!req.headers.authorization ? 401 : !body ? 422 : 200).end();
  }));
  const dashboard = spawn(process.execPath, ['web/backend/web.js'], {
    env: { ...process.env, PERF_WEB_PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  t.after(() => dashboard.kill());
  const lines = createInterface({ input: dashboard.stdout });
  const [startup] = await once(lines, 'line', { signal: t.signal });
  const endpoint = new URL('/api/run', startup.match(/http:\/\/\S+$/)[0]);
  const settings = {
    url: 'http://127.0.0.1:' + target, method: 'POST', profile: 'smoke',
    status: 200, users: 1, duration: 5, p95: 500, errorRate: 1,
  };
  async function submit(fields) {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...settings, ...fields }), signal: t.signal,
    });
    return { status: response.status, data: await response.json() };
  }

  const invalid = await submit({ headers: '{bad' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.field, 'headers');
  assert.match(invalid.data.message, /Headers as a JSON object/);

  const missingHeaders = await submit({ headers: ' ' });
  assert.equal(missingHeaders.status, 200);
  assert.match(missingHeaders.data.requestIssues.join(' '), /HTTP 401.*Headers is empty/);

  const missingBody = await submit({ headers: '{"Authorization":"Bearer test"}' });
  assert.match(missingBody.data.requestIssues.join(' '), /HTTP 422.*Body is empty/);

  const expectedRejection = await submit({ status: 401 });
  assert.deepEqual(expectedRejection.data.requestIssues, []);
  const validEmptyRequest = await submit({ method: 'GET' });
  assert.equal(validEmptyRequest.data.status, 'passed');
  assert.deepEqual(validEmptyRequest.data.requestIssues, []);

  const load = await submit({ url: settings.url + '/load', method: 'GET', profile: 'load', users: 50 });
  assert.equal(load.status, 200, load.data.message);
  assert.equal(load.data.status, 'failed');
  const users = load.data.virtualUsers;
  assert.deepEqual(users.map(({ vu }) => vu), Array.from({ length: 50 }, (_, index) => index + 1));
  const total = users.reduce((sum, { passes, fails }) => sum + passes + fails, 0);
  assert.equal(total, load.data.report.metrics.http_reqs.count);
  const outcomes = users.flatMap(({ requests }) => requests.flatMap(({ outcomes }) => outcomes));
  assert.ok(outcomes.some(({ status, passed }) => status === 200 && passed));
  assert.ok(outcomes.some(({ status, passed }) => status === 503 && !passed));
});

test('dashboard runs mixed manual methods with per-route settings', { skip: !k6Available, timeout: 20000 }, async (t) => {
  const calls = [];
  const target = await listen(t, createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push([req.method, req.url, req.headers['x-request'], body]);
    const statuses = { GET: 200, POST: 201, PATCH: 202, DELETE: 204 };
    const status = req.headers['x-request'] === 'denied' ? 401 : statuses[req.method];
    res.writeHead(status ?? 405).end();
  }));
  const dashboard = spawn(process.execPath, ['web/backend/web.js'], {
    env: { ...process.env, PERF_WEB_PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  t.after(() => dashboard.kill());
  const lines = createInterface({ input: dashboard.stdout });
  const [startup] = await once(lines, 'line', { signal: t.signal });
  const endpoint = new URL('/api/run', startup.match(/http:\/\/\S+$/)[0]);
  const settings = {
    url: 'http://127.0.0.1:' + target, method: 'GET', status: 200, headers: { 'X-Request': 'shared' },
    profile: 'smoke', users: 4, duration: 5, p95: 500, errorRate: 0,
    routes: [
      { path: '/items', weight: 25 },
      { path: '/items', weight: 25, method: 'POST', headers: '{"X-Request":"create"}', body: '{"name":"example"}' },
      { path: '/items/1', weight: 25, method: 'PATCH', status: 202, body: '{"name":"updated"}' },
      { path: '/items/1', weight: 25, method: 'DELETE', headers: {} },
    ],
  };
  async function submit() {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings), signal: t.signal,
    });
    return { status: response.status, data: await response.json() };
  }

  const valid = await submit();
  assert.equal(valid.status, 200, valid.data.message);
  assert.equal(valid.data.status, 'passed');
  assert.deepEqual(valid.data.routes.map(({ method, status, vus }) => [method, status, vus]), [
    ['GET', 200, 1], ['POST', 201, 1], ['PATCH', 202, 1], ['DELETE', 204, 1],
  ]);
  assert.deepEqual(calls.sort(), [
    ['DELETE', '/items/1', undefined, ''],
    ['GET', '/items', 'shared', ''],
    ['PATCH', '/items/1', 'shared', '{"name":"updated"}'],
    ['POST', '/items', 'create', '{"name":"example"}'],
  ]);

  settings.routes[1].headers = '{bad';
  const invalid = await submit();
  assert.equal(invalid.status, 400);
  assert.match(invalid.data.message, /Route 2 \(POST \/items\).*Headers as a JSON object/);

  settings.routes[1].headers = '{"X-Request":"denied"}';
  const rejected = await submit();
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.status, 'failed');
  assert.equal(rejected.data.requestIssues.length, 1);
  assert.match(rejected.data.requestIssues[0], /^POST \/items\. HTTP 401/);
});

test('dashboard runs all 50 imported requests as one k6 iteration', { skip: !k6Available, timeout: 20000 }, async (t) => {
  const calls = [];
  const server = fixture();
  server.on('request', (req) => calls.push({ method: req.method, path: req.url, auth: req.headers.authorization }));
  const target = await listen(t, server);
  const dashboard = spawn(process.execPath, ['web/backend/web.js'], {
    env: { ...process.env, PERF_WEB_PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  t.after(() => dashboard.kill());
  const lines = createInterface({ input: dashboard.stdout });
  const [startup] = await once(lines, 'line', { signal: t.signal });
  const endpoint = new URL('/api/run-collection', startup.match(/http:\/\/\S+$/)[0]);
  const collection = JSON.parse(await readFile('k6/examples/demo.postman_collection.json', 'utf8'));
  collection.auth = { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}' }] };
  const requestIds = ['0', ...collection.item.slice(1).flatMap(({ item }, i) => item.map((_, j) => (i + 1) + '.' + j))];
  const environment = { values: [
    { key: 'baseUrl', value: 'http://127.0.0.1:' + target, enabled: true },
    { key: 'token', value: 'demo-token', enabled: true },
  ] };
  const submit = (settings, selection) => fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: t.signal,
    body: JSON.stringify({
      profile: 'smoke', users: 1, duration: 5, p95: 1000, errorRate: 0, ...settings,
      collectionRun: { collection, environment, requestIds, ...selection },
    }),
  });
  const response = await submit();
  const result = await response.json();
  assert.equal(response.status, 200, result.message);
  assert.equal(result.status, 'passed', JSON.stringify(result.report?.thresholdFailures));
  assert.equal(result.requests.length, 50);
  assert.equal(result.report.metrics.http_reqs.count, 50);
  assert.equal(result.virtualUsers.length, 1);
  assert.equal(result.virtualUsers[0].passes, 50);
  assert.deepEqual(result.virtualUsers[0].requests.map(({ step }) => step), result.requests.map(({ step }) => step));
  assert.ok(result.virtualUsers[0].requests.every(({ responseTime, responseSize }) =>
    Number.isFinite(responseTime) && Number.isFinite(responseSize)));
  assert.deepEqual(calls.map(({ method }) => method), result.requests.map(({ method }) => method));
  assert.ok(calls.every(({ auth }) => auth === 'Bearer demo-token'));
  assert.doesNotMatch(JSON.stringify(result), /demo-token/);

  calls.length = 0;
  const selection = { requestIds: ['0', '1.0', '1.1'], methodWeights: { GET: 30, POST: 50 } };
  const weighted = await submit({ users: 16 }, selection);
  const mix = await weighted.json();
  assert.equal(weighted.status, 200, mix.message);
  assert.equal(mix.status, 'passed');
  assert.equal(mix.report.metrics.http_reqs.count, 16);
  assert.equal(calls.filter(({ method }) => method === 'POST').length, 10);
  assert.equal(calls.filter(({ method, path }) => method === 'GET' && path === '/ready').length, 3);
  assert.equal(calls.filter(({ method, path }) => method === 'GET' && path === '/demo/items/1').length, 3);
  assert.ok(calls.every(({ auth }) => auth === 'Bearer demo-token'));

  calls.length = 0;
  const missing = await submit({}, { ...selection, methodWeights: { GET: 30 } });
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).message, /each selected HTTP method/);
  const invalid = await submit({}, { ...selection, methodWeights: { GET: 30, POST: 0 } });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).message, /whole numbers from 1 to 100/);
  assert.equal(calls.length, 0);
});

test('runs an authenticated HTTP workflow with polling, typed input and metrics', { skip: !k6Available }, async (t) => {
  const port = await listen(t, fixture());
  const { report } = await run(t, 'k6/examples/commerce.json', { BASE_URL: 'http://127.0.0.1:' + port }, {
    scenario: 'checkout', once: true,
  });
  assert.equal(report.metrics.perf_transaction_successes.count, 1);
  assert.equal(report.metrics.perf_transaction_failed.rate, 0);
  assert.ok(report.metrics.perf_sample_order_polls.max >= 1);
});

test('executes shortened versions of all six load profiles', { skip: !k6Available }, async (t) => {
  const port = await listen(t, fixture());
  const directory = await temp(t);
  const path = join(directory, 'load-profiles.json');
  const stages = [{ duration: '1s', target: 1 }];
  const workloads = {
    load: { vus: 1, duration: '1s' },
    stress: { startVUs: 1, stages },
    spike: { startVUs: 1, stages },
    soak: { vus: 1, duration: '1s' },
    breakpoint: { startVUs: 1, stages },
  };
  await writeFile(path, JSON.stringify({ name: 'load-profiles', scenarios: { api: {
    workloads,
    steps: [
      { name: 'ready', kind: 'http', url: '{{env.BASE_URL}}/ready' },
      { name: 'pace', kind: 'sleep', seconds: 0.05 },
    ],
  } } }));
  for (const profile of Object.keys(profiles)) {
    const { report } = await run(t, path, { BASE_URL: 'http://127.0.0.1:' + port }, { profile });
    assert.ok(report.metrics.perf_transaction_successes.count >= 1, profile);
  }
});

test('runs file upload, websocket and unary gRPC together', { skip: !k6Available }, async (t) => {
  const port = await listen(t, fixture());
  const grpcPort = await listen(t, grpcFixture());
  const { report } = await run(t, 'k6/examples/protocols.json', {
    BASE_URL: 'http://127.0.0.1:' + port,
    WS_URL: 'ws://127.0.0.1:' + port + '/echo',
    GRPC_ADDRESS: '127.0.0.1:' + grpcPort,
  });
  assert.equal(report.metrics.perf_transaction_successes.count, 3);
  assert.equal(report.metrics.ws_msgs_received.count, 1);
  assert.ok(report.metrics.grpc_req_duration.max >= 0);
});

test('runs browser journey and API workflow in one report', {
  skip: !k6Available || !process.env.K6_BROWSER_EXECUTABLE_PATH,
}, async (t) => {
  const port = await listen(t, fixture());
  const { report } = await run(t, 'k6/examples/commerce.json', { BASE_URL: 'http://127.0.0.1:' + port }, { once: true });
  assert.equal(report.metrics.perf_transaction_successes.count, 2);
  assert.ok(report.metrics.browser_web_vital_lcp || report.metrics.browser_http_req_duration);
});

test('round-trips MQTT telemetry through the extension adapter', {
  skip: !k6Available || !process.env.PERF_TEST_MQTT,
}, async (t) => {
  const port = await listen(t, mqttFixture());
  const { report } = await run(t, 'k6/examples/mqtt.json', { MQTT_BROKER: 'mqtt://127.0.0.1:' + port });
  assert.equal(report.metrics.perf_transaction_successes.count, 1);
  assert.ok(report.metrics.perf_sample_delivery_ms.max >= 0);
});

test('CLI runs a case, persists a report and compares it', { skip: !k6Available }, async (t) => {
  const port = await listen(t, fixture());
  const directory = await temp(t);
  const script = join(directory, 'script.js');
  const report = join(directory, 'report.json');
  await exec(process.execPath, ['k6/src/cli.js', 'run', 'k6/examples/commerce.json', '--scenario', 'checkout',
    '--once', '--out', script, '--report', report], {
    env: { ...process.env, BASE_URL: 'http://127.0.0.1:' + port },
  });
  const result = await exec(process.execPath, ['k6/src/cli.js', 'compare', report, report]);
  assert.equal(JSON.parse(result.stdout).passed, true);
});

test('returns nonzero k6 exit code when assertions breach thresholds', { skip: !k6Available }, async (t) => {
  const port = await listen(t, fixture());
  const directory = await temp(t);
  const path = join(directory, 'invalid-expect.json');
  await writeFile(path, JSON.stringify({ name: 'expected-failure', scenarios: { api: { steps: [{
    name: 'assert', kind: 'http', url: '{{env.BASE_URL}}/metrics',
    expect: [{ path: 'json.missing', op: 'exists' }],
  }] } } }));
  await assert.rejects(run(t, path, { BASE_URL: 'http://127.0.0.1:' + port }), (error) => error.code === 99);
});

test('comparison fails regressions and missing metrics', () => {
  const rules = [{ metric: 'latency', stat: 'p(95)', direction: 'lower', relative: 0.1 }];
  const report = (value) => ({ metrics: { latency: { 'p(95)': value } } });
  assert.equal(compare(report(100), report(110), rules).passed, true);
  assert.equal(compare(report(100), report(111), rules).passed, false);
  assert.equal(compare(report(100), { metrics: {} }, rules).passed, false);
});

test('rejects an unknown scenario before emitting script', async (t) => {
  const directory = await temp(t);
  await assert.rejects(generate(resolve('k6/examples/commerce.json'), join(directory, 'out.js'),
    { scenario: 'missing' }), /Unknown scenario/);
});

test('builds a plain-language, one-page PDF report with escaped text and a short failure list', async () => {
  const { buildReportPdf } = await import('../../web/frontend/report-pdf.js');
  const requests = Array.from({ length: 60 }, (_, i) => ({ step: 'step-' + i, name: 'Payment (' + i + ') \\ transfer' }));
  const result = {
    status: 'failed', profile: 'load', target: 'Test payments', requests, skipped: [{}, {}],
    virtualUsers: [
      { requests: requests.map(({ step }) => ({ step, scenario: 'collection', fails: 1 })) },
      { requests: [{ step: requests[0].step, scenario: 'collection', fails: 4 }] },
    ],
    report: {
      durationMs: 15000, thresholdFailures: ['http_req_duration: p(95)<=500'],
      metrics: {
        http_reqs: { count: 120 }, http_req_duration: { avg: 150, 'p(95)': 620 },
        perf_transaction_failed: { rate: 0.07 },
      },
    },
  };
  const bytes = buildReportPdf(result, { users: 10, p95: 500, errorRate: 7 }, new Date(2026, 0, 2, 3, 4));
  const text = Buffer.from(bytes).toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4'));
  assert.ok(text.trimEnd().endsWith('%%EOF'));
  assert.match(text, /\/Count 1\b/);
  assert.match(text, /FAILED/);
  assert.match(text, /Payment \\\(0\\\) \\\\ transfer\) Tj ET[\s\S]*?\(5\) Tj ET/);
  assert.match(text, /55 other requests also failed/);
  assert.match(text, /2 selected requests were skipped/);
  assert.match(text, /\(Missed\) Tj ET[\s\S]*\(Met\) Tj ET/);
  assert.doesNotMatch(text, /http_req_duration/);
  const xref = Number(/startxref\n(\d+)/.exec(text)[1]);
  assert.equal(text.slice(xref, xref + 4), 'xref');
  const offsets = [...text.slice(xref).matchAll(/(\d{10}) 00000 n/g)].map((match) => Number(match[1]));
  offsets.forEach((offset, index) => assert.equal(text.slice(offset).indexOf((index + 1) + ' 0 obj'), 0));
  const empty = buildReportPdf({ status: 'error', report: { metrics: { http_reqs: { count: 0 },
    http_req_duration: { avg: 0, 'p(95)': 0 }, perf_transaction_failed: { rate: 0 } } } },
  { users: 1, p95: 500, errorRate: 1 });
  const incomplete = Buffer.from(empty).toString('latin1');
  assert.match(incomplete, /INCOMPLETE/);
  assert.match(incomplete, /Unavailable/);
  assert.doesNotMatch(incomplete, /\(Met\)/);
});

test('collectionForK6 transfers form-data text fields and rejects file-only bodies', () => {
  const collection = {
    info: { name: 'Form data', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: [
      {
        name: 'Patch profile',
        request: {
          method: 'PATCH',
          header: [{ key: 'Authorization', value: 'Bearer token' }],
          body: {
            mode: 'formdata',
            formdata: [
              { key: 'name', value: 'Updated', type: 'text' },
              { key: 'image', type: 'file', src: [] },
            ],
          },
          url: 'https://api.example.com/users/me',
        },
      },
      {
        name: 'Image only',
        request: {
          method: 'PATCH',
          body: { mode: 'formdata', formdata: [{ key: 'image', type: 'file', src: [] }] },
          url: 'https://api.example.com/users/me',
        },
      },
      {
        name: 'Attached file',
        request: {
          method: 'POST',
          body: { mode: 'formdata', formdata: [{ key: 'image', type: 'file', src: '/tmp/photo.png' }] },
          url: 'https://api.example.com/photos',
        },
      },
    ],
  };
  const transferred = collectionForK6({ collection, requestIds: ['0'] });
  assert.deepEqual(transferred.selected[0].body, { name: 'Updated' });
  assert.equal(transferred.selected[0].headers.Authorization, 'Bearer token');
  assert.equal(transferred.selected[0].headers['Content-Type'], undefined);
  assert.deepEqual(transferred.skipped, []);
  assert.throws(() => collectionForK6({ collection, requestIds: ['1'] }), /no text fields/);
  assert.throws(() => collectionForK6({ collection, requestIds: ['2'] }), /file uploads/i);
  const mixed = collectionForK6({ collection, requestIds: ['0', '1', '2'] });
  assert.equal(mixed.selected.length, 1);
  assert.equal(mixed.skipped.length, 2);
  assert.match(mixed.skipped[0].reason, /Image only/);
  assert.match(mixed.skipped[1].reason, /Attached file/);
});
