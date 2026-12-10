import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compare } from './compare.js';
import { generate } from './generator.js';
import { objectives, profiles } from './profiles.js';

const k6Directory = fileURLToPath(new URL('../', import.meta.url));

const help = `ERA InfoTech performance test generator

  npm run perf -- list
  npm run perf -- generate CASE.json [--out SCRIPT.js] [--profile NAME] [--scenario NAME] [--once] [--skip-lifecycle]
  npm run perf -- run CASE.json [generate options] [--report REPORT.json] [--k6 BINARY]
  npm run perf -- compare BASELINE.json CANDIDATE.json [--rules RULES.json]
`;

const options = {
  out: { type: 'string' },
  profile: { type: 'string' },
  scenario: { type: 'string' },
  once: { type: 'boolean' },
  'skip-lifecycle': { type: 'boolean' },
  report: { type: 'string' },
  k6: { type: 'string' },
  rules: { type: 'string' },
};

async function executeK6(binary, script, env) {
  return await new Promise((resolveExit, reject) => {
    const args = ['run', '--quiet', '--no-usage-report', '--include-system-env-vars', script];
    const child = spawn(binary, args, { stdio: 'inherit', env });
    child.once('error', reject);
    child.once('exit', (status, signal) => {
      if (signal) reject(new Error('k6 terminated by ' + signal));
      else resolveExit(status);
    });
  });
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === 'help') {
    console.log(help);
    return 0;
  }
  const available = {
    list: [],
    generate: ['out', 'profile', 'scenario', 'once', 'skip-lifecycle'],
    run: ['out', 'profile', 'scenario', 'once', 'skip-lifecycle', 'report', 'k6'],
    compare: ['rules'],
  };
  if (!Object.hasOwn(available, command)) throw new Error('Unknown command: ' + command);
  const { positionals, values } = parseArgs({
    args, options: Object.fromEntries(available[command].map((key) => [key, options[key]])),
    allowPositionals: true,
  });
  const count = { list: 0, compare: 2 }[command] ?? 1;
  if (positionals.length !== count) throw new Error(help);
  if (command === 'list') {
    console.log(JSON.stringify({ profiles: Object.keys(profiles), objectives }, null, 2));
    return 0;
  }
  if (command === 'compare') {
    const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
    const [baseline, candidate, rules] = await Promise.all([
      ...positionals.map(readJson),
      values.rules ? readJson(values.rules) : undefined,
    ]);
    const result = compare(baseline, candidate, rules);
    console.log(JSON.stringify(result, null, 2));
    return result.passed ? 0 : 1;
  }
  const [source] = positionals;
  const name = basename(source, extname(source));
  const runId = randomUUID();
  const key = command === 'run' ? `${name}-${runId}` : name;
  const output = resolve(values.out ?? resolve(k6Directory, 'generated', `${key}.js`));
  const report = resolve(values.report ?? resolve(k6Directory, 'reports', `${key}.json`));
  if (command === 'run' && [resolve(source), output].includes(report)) {
    throw new Error('Report must have a separate path');
  }
  const script = await generate(source, output, { ...values, skipLifecycle: values['skip-lifecycle'] });
  console.log('Script ' + script);
  if (command === 'generate') return 0;
  await mkdir(dirname(report), { recursive: true });
  console.log('Report ' + report);
  return await executeK6(values.k6 ?? process.env.K6_BINARY ?? 'k6', script, {
    ...process.env, PERF_REPORT: report, PERF_RUN_ID: runId,
  });
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
