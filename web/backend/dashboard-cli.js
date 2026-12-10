import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { planCollection, previewCollection, selectCollectionRequests } from './collection-plan.js';
import { getCollectionRun, startCollectionRun } from './collection-runs.js';
import { runDashboard } from './dashboard-run.js';
import { buildReportPdf } from '../frontend/report-pdf.js';

const help = `ERA InfoTech dashboard commands

  npm run dashboard -- preview COLLECTION.json [--environment ENVIRONMENT.json]
  npm run dashboard -- postman COLLECTION.json [--environment ENVIRONMENT.json]
      [--methods GET,POST] [--requests 0,1.2] [--report REPORT.json]
  npm run dashboard -- run SETTINGS.json [--k6 BINARY] [--report REPORT.json] [--pdf REPORT.pdf]
`;

const commandOptions = {
  preview: ['environment'],
  postman: ['environment', 'methods', 'requests', 'report'],
  run: ['k6', 'report', 'pdf'],
};

const json = (data) => JSON.stringify(data, null, 2) + '\n';
const csv = (value) => value?.split(',').map((item) => item.trim());
const allMethods = (requests) => [...new Set(requests.map(({ method }) => method))];

async function readJson(file) {
  const text = await readFile(file, 'utf8');
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Invalid JSON in ' + file);
  }
}

async function save(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function pathKey(file) {
  const path = await realpath(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return resolve(file);
  });
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

async function checkOutputPaths(inputs, outputs) {
  const outputFiles = outputs.filter(Boolean);
  if (!outputFiles.length) return;
  const [inputPaths, outputPaths] = await Promise.all([
    Promise.all(inputs.filter(Boolean).map(pathKey)),
    Promise.all(outputFiles.map(pathKey)),
  ]);
  if (new Set(outputPaths).size !== outputPaths.length || outputPaths.some((path) => inputPaths.includes(path))) {
    throw new Error('Use a separate path for each output file.');
  }
}

async function runSettings(file, values) {
  const input = await readJson(file);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Enter test settings.');
  const useCollection = Object.hasOwn(input, 'collectionRun');
  const selection = input.collectionRun;
  if (useCollection && (!selection || typeof selection !== 'object' || Array.isArray(selection))) {
    throw new Error('Enter collection run settings.');
  }
  const directory = dirname(resolve(file));
  const collectionFile = selection?.collectionFile === undefined ? undefined : resolve(directory, selection.collectionFile);
  const environmentFile = selection?.environmentFile === undefined ? undefined : resolve(directory, selection.environmentFile);
  await checkOutputPaths([file, collectionFile, environmentFile], [values.report, values.pdf]);
  if (useCollection) {
    const [collection, environment] = await Promise.all([
      collectionFile ? readJson(collectionFile) : selection.collection,
      environmentFile ? readJson(environmentFile) : selection.environment,
    ]);
    const { requests } = planCollection(collection);
    const selected = selectCollectionRequests(requests,
      selection.methods === undefined ? allMethods(requests) : selection.methods, selection.requestIds);
    input.collectionRun = { collection, environment, requestIds: selected.map(({ id }) => id),
      methodWeights: selection.methodWeights };
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  let result;
  try {
    result = await runDashboard(input, { signal: controller.signal, useCollection, binary: values.k6 });
  } catch (error) {
    if (controller.signal.aborted) return 130;
    if (error.code === 'ENOENT') throw new Error('k6 was not found. Make sure k6 is on your PATH or set K6_BINARY.');
    throw error;
  } finally {
    process.removeListener('SIGINT', cancel);
  }
  if (!result) return 130;
  const output = json(result);
  process.stdout.write(output);
  if (values.report) await save(values.report, output);
  if (values.pdf && result.report) await save(values.pdf, buildReportPdf(result, input));
  if (result.message) console.error(result.message);
  return result.status === 'passed' ? 0 : 1;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help') {
    console.log(help);
    return 0;
  }
  if (!Object.hasOwn(commandOptions, command)) throw new Error('Unknown command: ' + command + '\n\n' + help);
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: {
      ...Object.fromEntries(commandOptions[command].map((key) => [key, { type: 'string' }])),
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  if (positionals.length !== 1) throw new Error(help);
  const [file] = positionals;
  if (command === 'run') return await runSettings(file, values);

  await checkOutputPaths([file, values.environment], [values.report]);
  const [collection, environment] = await Promise.all([
    readJson(file),
    values.environment ? readJson(values.environment) : undefined,
  ]);
  if (command === 'preview') {
    process.stdout.write(json(previewCollection({ collection, environment })));
    return 0;
  }
  const methods = csv(values.methods)?.map((method) => method.toUpperCase()) ??
    allMethods(planCollection(collection).requests);
  const { runId, done } = startCollectionRun({ collection, environment, methods, requestIds: csv(values.requests) });
  await done;
  const result = getCollectionRun(runId);
  const output = json(result);
  process.stdout.write(output);
  if (values.report) await save(values.report, output);
  return ['passed', 'completed'].includes(result.status) ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
