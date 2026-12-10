import { readFile, mkdir, writeFile, access } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { objectives, profiles } from './profiles.js';

const runtime = await readFile(new URL('./runtime.js', import.meta.url), 'utf8');
const kinds = new Set(['http', 'poll', 'browser', 'websocket', 'grpc', 'adapter', 'sleep']);
const defaults = {
  perf_transaction_failed: ['rate==0'],
  perf_transaction_successes: ['count>0'],
};
const json = (value) => JSON.stringify(value, null, 2);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const named = (value) => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]*$/.test(value);
const own = (value, key) => Object.hasOwn(value, key);

function requireCase(condition, message) {
  if (!condition) throw new Error(message);
}

export function validateMethodWeights(weights, methods) {
  const selected = new Set(methods);
  requireCase(object(weights) && selected.size > 0 && Object.keys(weights).length === selected.size &&
    [...selected].every((method) => own(weights, method)), 'Set a traffic weight for each selected HTTP method.');
  requireCase(Object.values(weights).every((weight) => Number.isInteger(weight) && weight >= 1 && weight <= 100),
    'Traffic weights must be whole numbers from 1 to 100.');
}

function validateSteps(steps, label, config, used) {
  requireCase(Array.isArray(steps) && steps.length > 0, `${label} requires at least one step`);
  const names = new Set();
  for (const step of steps) {
    requireCase(object(step) && named(step.name) && kinds.has(step.kind), `${label} has an invalid step name or kind`);
    const field = `${label}.${step.name}`;
    requireCase(!names.has(step.name), `${field} is duplicated`);
    names.add(step.name);
    used.add(step.kind);
    if (['http', 'poll', 'websocket'].includes(step.kind)) {
      requireCase(typeof step.url === 'string' && step.url.length > 0, `${field} needs a URL`);
    }
    if (step.kind === 'poll') {
      requireCase(Array.isArray(step.expect) && step.expect.length > 0, `${field} needs an expect condition`);
    }
    for (const key of ['timeoutMs', 'requestTimeoutMs', 'intervalMs']) {
      if (own(step, key)) {
        requireCase(Number.isSafeInteger(step[key]) && step[key] > 0, `${field}.${key} must be a positive integer`);
      }
    }
    if (own(step, 'statuses')) {
      requireCase(Array.isArray(step.statuses) && step.statuses.length > 0 && step.statuses.every(Number.isInteger),
        `${field}.statuses must be a nonempty array of status codes`);
    }
    if (step.kind === 'http' || step.kind === 'poll') {
      requireCase(['body', 'json', 'upload'].filter((key) => own(step, key)).length <= 1,
        `${field} can use one of body, json or upload`);
    }
    if (step.kind === 'browser') {
      requireCase(Array.isArray(step.actions) && step.actions.length > 0, `${field} needs browser actions`);
      for (const action of step.actions) {
        requireCase(object(action) && ['goto', 'click', 'fill', 'press', 'waitFor', 'text'].includes(action.do),
          `${field} has an invalid browser action`);
        if (action.do === 'goto') requireCase(typeof action.url === 'string', `${field} needs an action URL`);
        else requireCase(typeof action.selector === 'string', `${field} needs an action selector`);
      }
    }
    if (step.kind === 'grpc') {
      requireCase(named(step.client) && own(config.grpc ?? {}, step.client) && typeof step.rpc === 'string' &&
        typeof step.address === 'string', `${field} needs a declared gRPC client, address and RPC method`);
    }
    if (step.kind === 'adapter') {
      requireCase(named(step.adapter) && own(config.adapters ?? {}, step.adapter), `${field} needs a declared adapter`);
    }
    if (step.kind === 'sleep') requireCase(Number.isFinite(step.seconds) && step.seconds >= 0, `${field} needs nonnegative seconds`);
    if (own(step, 'expect')) {
      requireCase(Array.isArray(step.expect), `${field}.expect must be an array`);
      for (const rule of step.expect) {
        requireCase(object(rule) && typeof rule.path === 'string' &&
          ['eq', 'ne', 'exists', 'absent', 'contains', 'gt', 'gte', 'lt', 'lte'].includes(rule.op ?? 'eq'),
        `${field} has an invalid expect condition`);
      }
    }
    if (own(step, 'sample')) {
      requireCase(object(step.sample) && Object.entries(step.sample).every(([name, path]) => /^[A-Za-z][A-Za-z0-9_]*$/.test(name) && typeof path === 'string'),
        `${field}.sample must map metric names to response paths`);
    }
  }
}

function build(config, overrides) {
  requireCase(object(config) && named(config.name), 'Case needs a name using letters, digits, hyphens or underscores');
  requireCase(object(config.scenarios) && Object.keys(config.scenarios).length > 0, 'Case needs at least one scenario');
  if (own(config, 'objectives')) {
    requireCase(Array.isArray(config.objectives) && config.objectives.every((key) => own(objectives, key)), 'Unknown performance objective');
  }
  const used = new Set();
  const scenarios = {};
  const entries = Object.entries(config.scenarios);
  const selected = overrides.scenario;
  const profileOverride = overrides.profile;
  const shortened = overrides.once || profileOverride === 'smoke';
  requireCase(!selected || own(config.scenarios, selected), `Unknown scenario: ${selected}`);
  const suite = Object.fromEntries(entries.filter(([name]) => !selected || name === selected));
  const sampleNames = new Set();
  for (const [index, [name, scenario]] of Object.entries(suite).entries()) {
    requireCase(named(name) && object(scenario), 'Invalid scenario name or definition');
    const profile = profileOverride ?? scenario.profile ?? 'smoke';
    requireCase(own(profiles, profile), `Unknown profile: ${profile}`);
    validateSteps(scenario.steps, name, config, used);
    if (own(scenario, 'methodWeights')) {
      requireCase(scenario.steps.every(({ kind }) => kind === 'http' || kind === 'sleep'),
        `${name} can only use HTTP and sleep steps with method weights`);
      validateMethodWeights(scenario.methodWeights,
        scenario.steps.filter(({ kind }) => kind === 'http').map(({ method }) => method ?? 'GET'));
    }
    for (const step of scenario.steps) {
      for (const metric of Object.keys(step.sample ?? {})) sampleNames.add(metric);
    }
    const hasBrowser = scenario.steps.some((step) => step.kind === 'browser');
    const tuning = (profileOverride ? scenario.workloads?.[profile] : scenario.workload) ?? {};
    const preset = profiles[profile];
    const workload = shortened ? profiles.smoke : {
      ...(tuning.executor && tuning.executor !== preset.executor ? {} : preset),
      ...tuning,
    };
    const scenarioOptions = hasBrowser ? { ...scenario.options, browser: { type: 'chromium' } } : scenario.options;
    scenarios[name] = {
      ...workload,
      exec: `scenario${index}`,
      tags: { ...scenario.tags, case: config.name, profile: shortened ? 'smoke' : profile },
      ...(scenarioOptions ? { options: scenarioOptions } : {}),
    };
  }
  if (!overrides.skipLifecycle) {
    if (config.setup) validateSteps(config.setup, 'setup', config, used);
    if (config.teardown) validateSteps(config.teardown, 'teardown', config, used);
    for (const step of [...config.setup ?? [], ...config.teardown ?? []]) {
      for (const metric of Object.keys(step.sample ?? {})) sampleNames.add(metric);
    }
    requireCase(![...config.setup ?? [], ...config.teardown ?? []].some((step) => step.kind === 'browser'),
      'Browser steps must run in a scenario');
  }
  const thresholds = { ...defaults };
  if (!shortened) {
    Object.assign(thresholds, config.thresholds);
    for (const [name, scenario] of Object.entries(suite)) {
      for (const [metric, terms] of Object.entries(scenario.thresholds ?? {})) {
        const [base, filters] = metric.replace(/}$/, '').split('{');
        requireCase(!filters?.split(',').some((filter) => filter.startsWith('scenario:')), 'Scenario thresholds already receive a scenario filter');
        thresholds[`${base}{scenario:${name}${filters ? `,${filters}` : ''}}`] = terms;
      }
    }
  }
  for (const name of Object.keys(suite)) {
    thresholds[`perf_transaction_successes{scenario:${name}}`] ??= ['count>0'];
  }
  const options = {
    summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
    ...config.options,
    scenarios,
    thresholds,
  };
  requireCase(!options.systemTags || options.systemTags.includes('scenario'), 'systemTags must include scenario');
  const effectiveConfig = { name: config.name, vars: config.vars, data: config.data, scenarios: suite };
  if (!overrides.skipLifecycle) Object.assign(effectiveConfig, { setup: config.setup, teardown: config.teardown });
  return { effectiveConfig, options, used, sampleNames };
}

function assetPath(output, asset) {
  const path = relative(dirname(output), asset).split(sep).join('/');
  requireCase(!/^[A-Za-z]:/.test(path), 'Use an output folder on the same drive as case assets');
  return path.startsWith('.') ? path : `./${path}`;
}

export async function generate(casePath, output, overrides = {}) {
  const source = resolve(casePath);
  const destination = resolve(output);
  requireCase(source !== destination && /\.js$/.test(destination), 'Output must be a separate .js file');
  const config = JSON.parse(await readFile(source, 'utf8'));
  const { effectiveConfig, options, used, sampleNames } = build(config, overrides);
  const imports = ["import { check, sleep } from 'k6';", "import execution from 'k6/execution';",
    "import { Counter, Rate, Trend } from 'k6/metrics';"];
  if (used.has('http') || used.has('poll')) imports.push("import http from 'k6/http';");
  if (used.has('browser')) imports.push("import { browser } from 'k6/browser';");
  if (used.has('websocket')) imports.push("import ws from 'k6/ws';");
  if (used.has('grpc')) imports.push("import grpc from 'k6/net/grpc';");
  const steps = [...effectiveConfig.setup ?? [], ...effectiveConfig.teardown ?? [],
    ...Object.values(effectiveConfig.scenarios).flatMap((scenario) => scenario.steps)];
  const uploads = [...new Set(steps.filter((step) => step.upload).map((step) => step.upload.file))];
  const files = [];
  for (const name of uploads) {
    requireCase(named(name) && typeof config.files?.[name] === 'string', 'Upload needs a declared input file');
    const path = resolve(dirname(source), config.files[name]);
    await access(path);
    files.push(`[${json(name)}, open(${json(assetPath(destination, path))}, 'b')]`);
  }
  const adapterNames = [...new Set(steps.filter((step) => step.kind === 'adapter').map((step) => step.adapter))];
  const grpcNames = [...new Set(steps.filter((step) => step.kind === 'grpc').map((step) => step.client))];
  for (const [index, name] of adapterNames.entries()) {
    const path = resolve(dirname(source), config.adapters[name]);
    await access(path);
    imports.push(`import adapter${index} from ${json(assetPath(destination, path))};`);
  }
  const constructors = [];
  for (const [index, name] of grpcNames.entries()) {
    const client = config.grpc[name];
    requireCase(Array.isArray(client.files) && client.files.length > 0, `gRPC client ${name} needs proto files`);
    const root = resolve(dirname(source), client.root ?? '.');
    await Promise.all(client.files.map((file) => access(resolve(root, file))));
    constructors.push(`const client${index} = new grpc.Client();\nclient${index}.load(${json([assetPath(destination, root)])}, ...${json(client.files)});`);
  }
  const table = (names, prefix) => `{ ${names.map((name, index) => `${json(name)}: ${prefix}${index}`).join(', ')} }`;
  const exports = Object.keys(effectiveConfig.scenarios).map((name, index) =>
    `export async function scenario${index}(data) { await runScenario(${json(name)}, data); }`);
  if (effectiveConfig.setup) exports.push("export async function setup() { return await runLifecycle(config.setup, {}, 'setup'); }");
  if (effectiveConfig.teardown) exports.push("export async function teardown(data) { await runLifecycle(config.teardown, data, 'teardown'); }");
  const script = [
    '// Generated by the ERA InfoTech performance test generator.',
    ...imports,
    `const config = JSON.parse(${json(json(effectiveConfig))});`,
    `export const options = JSON.parse(${json(json(options))});`,
    ...constructors,
    `const adapters = ${table(adapterNames, 'adapter')};`,
    `const grpcClients = ${table(grpcNames, 'client')};`,
    `const inputFiles = new Map([${files.join(', ')}]);`,
    `const sampleMetrics = new Map(${json([...sampleNames])}.map((name) => [name, new Trend('perf_sample_' + name)]));`,
    runtime,
    ...exports,
  ].join('\n\n');
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, script, 'utf8');
  return destination;
}
