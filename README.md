# ERA InfoTech performance test generator

A Node.js CLI for ERA InfoTech that turns JSON workflows into executable k6 JavaScript. Use the same generator for fintech, ERP, IoT, e-commerce, and other systems by supplying each project's operations, data, target environment, and performance thresholds.

## Run locally

Use Node.js 20.6 or later and k6 2.4 or later. No npm dependencies are required. Run the fixture in one terminal.

```powershell
node examples/local-server.js
```

Set `BASE_URL=http://127.0.0.1:8080` in the project-root `.env` file. In a second terminal, run the checkout smoke test. This command works in Bash and PowerShell.

```text
node --env-file=.env src/cli.js run examples/commerce.json --scenario checkout --once
```

Run the WebSocket, unary gRPC, and file upload scenarios.

```powershell
$env:WS_URL = 'ws://127.0.0.1:8080/echo'
$env:GRPC_ADDRESS = '127.0.0.1:50051'
node src/cli.js run examples/protocols.json
```

For the hybrid HTTP and browser suite, make Chromium available to k6. Set `K6_BROWSER_EXECUTABLE_PATH` if k6 cannot locate it. Use `node src/cli.js run examples/commerce.json --once` to run each scenario once. Use the same command without `--once` for the configured traffic.

For MQTT, set `MQTT_BROKER` and run `node src/cli.js run examples/mqtt.json`. The adapter uses the Grafana MQTT extension. Supply an extension-enabled binary with `--k6` when automatic extension resolution is unavailable. The example uses a unique topic per iteration and measures delivery back through the broker. [Grafana MQTT extension](https://grafana.com/docs/k6/latest/javascript-api/k6-x-mqtt/)

## Browser dashboard

From the project directory, run `node src/web.js` and open `http://127.0.0.1:4173`. The dashboard includes demo routes. Enter a base URL, add one or more paths with traffic weights that total 100% (for example 60% `/home`, 20% `/product`, 20% `/blog`), choose a load profile, set the workload and thresholds, then select **Run test**. Virtual users are split across routes by weight. For stress, spike, and breakpoint profiles, set baseline VUs plus ramp-up, peak hold, and ramp-down seconds in the VU timeline. Keep targets and secrets in `.env` for CLI runs. Load shape belongs in the dashboard or case JSON `workload.stages`. Review the latency chart and threshold outcomes. To copy the run data, open **Log / Report**, select **JSON**, and click **Copy JSON**. Use the CLI for multi-step cases and protocol adapters, or run [examples/routes.json](examples/routes.json) for a weighted multi-path CLI case.

## Commands

| Command | Output |
|---|---|
| `node src/cli.js list` | Load profile names and performance objectives. |
| `node src/cli.js generate CASE.json --out generated/case.js` | k6 JavaScript script. |
| `node src/cli.js run CASE.json --report reports/result.json` | k6 exit code and a JSON report. |
| `node src/cli.js compare BASELINE.json CANDIDATE.json --rules examples/comparison-rules.json` | Pass/fail and metric deltas. A regression or missing required metric exits nonzero. |
| `node --test test/project.test.js` | Unit and loopback integration tests. Set `K6_BROWSER_EXECUTABLE_PATH` to include Chromium and `PERF_TEST_MQTT=1` to include MQTT. |

`generate` and `run` accept `--scenario NAME` and `--profile NAME`. Use `--once` or `--profile smoke` to run each selected scenario once without its load-specific thresholds. The default smoke checks require a successful transaction per scenario and zero failed transactions. Setup and teardown still run. Use `--skip-lifecycle` when a case can run independently of those steps.

Run the generated script directly with `k6 run generated/case.js` when you want additional k6 flags or outputs. Set `PERF_REPORT` to write the same JSON report. Generated scripts that use proto files, uploads, or adapters reference those assets by relative path. Keep their directory layout when moving them or package them with k6.

## Load profiles

| Profile | Workload |
|---|---|
| `smoke` | One virtual user and one iteration per selected scenario. |
| `load` | A steady normal workload. |
| `stress` | Stages that rise to sustained high load. |
| `spike` | A quick rise, a peak, a quick drop, and a recovery period. |
| `soak` | A prolonged steady workload. |
| `breakpoint` | Increasing stages. Configure an aborting threshold to stop once the target is breached. Use a duration long enough to collect meaningful samples at each level. |

`workload` overrides the scenario's default profile. `workloads` can define separate overrides for CLI-selected profiles. Use a VU-based executor to model concurrent users and an arrival-rate executor to model iterations started per unit of time. A workflow iteration can issue multiple requests. Track `dropped_iterations` on arrival-rate runs to detect when the requested workload was missed. [k6 executors](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/) · [k6 thresholds](https://grafana.com/docs/k6/latest/using-k6/thresholds/)

## Workflows and assertions

Each named scenario has a profile, a list of steps, and optional tags and thresholds. Scenarios in the same case can run concurrently. The generator's default thresholds require every scenario to produce a successful transaction. Override the transaction failure threshold for experiments with an explicit error budget.

| Step | Supported operations |
|---|---|
| `http` | Methods, headers, cookies via k6's cookie jar, JSON, raw text such as SOAP XML, binary and multipart upload, and binary download. Use an HTTP POST with `query` and `variables` for GraphQL. |
| `poll` | Repeat an HTTP request until assertions pass or the deadline expires. Use it for settlement, queued work, readiness, or any asynchronous outcome. |
| `browser` | Navigate, click, fill, press, wait for a selector, and capture text in one browser journey. |
| `websocket` | Connect, optionally send text or JSON, and optionally wait for a response. |
| `grpc` | Unary RPCs using declared proto files, with TLS or plaintext and optional metadata. |
| `adapter` | Run a case-relative k6 JavaScript module for a custom operation. Use it to add gRPC streaming, binary WebSocket messages, MQTT, SQL, or another protocol when a suitable k6 module exists. |
| `sleep` | Add think time between steps in a user workflow. |

Use `{{env.BASE_URL}}` for a target and `{{env.API_TOKEN}}` for a secret. The CLI reads environment variables from the running process. `{{vars.name}}` reads case constants, `{{row.field}}` reads a row selected by scenario iteration, and `{{run.id}}`, `{{run.scenario}}`, and `{{run.iteration}}` can build unique test identifiers. `{{setup.session.json.token}}` reads from a setup step, and `{{steps.order.json.id}}` correlates a later request with an earlier response. When the entire field is a template token, its JSON type is preserved.

Each step returns a result with an `ok` flag. Additional `expect` predicates use a dotted response path and one of `eq`, `ne`, `exists`, `absent`, `contains`, `gt`, `gte`, `lt`, and `lte`. The empty path matches the whole result. HTTP and gRPC steps support explicit `statuses`. Assert GraphQL data explicitly and use an `absent` assertion for application errors when appropriate.

`sample` maps a metric suffix to a numeric response path. For instance, `"sample": { "queue_depth": "json.waiting" }` emits a `perf_sample_queue_depth` trend. The runtime also records transaction and step latency and failure rates. Put thresholds in the scenario to scope them to that scenario. Use stable step names and tags for metrics. Use a named probe or query your telemetry system to capture server-side data such as CPU usage and replica count.

An adapter module exports a default function receiving `(input, context)`. It can return a result or a promise for a result. For example, `{ ok: true, elapsedMs: 42 }` can be asserted and sampled like a built-in step. Adapter modules execute with the k6 JavaScript runtime.

## Performance objectives and recipes

`objectives` records the case's measurement goals. Steps, scenarios, thresholds, and comparison rules implement the measurements. The same objective can use different load profiles across projects.

| Objective | Recipe |
|---|---|
| Capacity | Run staged or fixed arrival rates. Record the highest workload that meets latency, error, and dropped-iteration targets. |
| Scalability | Repeat the capacity case at each replica count or resource allocation and compare sustainable throughput. |
| Autoscaling | Ramp load while a separate scenario samples replica count and foreground latency. Measure the time taken to return to the latency target. |
| Concurrency | Run parallel writes against shared records. Assert business invariants such as inventory or balance consistency through the API. |
| Data volume | Run against seeded datasets of different sizes and compare completed reports. |
| Resource efficiency | Sample server CPU, memory, and I/O in a separate scenario and correlate with successful throughput. |
| Cold start | Reset the target between runs, use a single iteration, and compare first-request timing with warm runs. |
| Cache | Compare cold and warm runs with an identical request mix. Sample cache hits or backend requests if exposed. |
| Failover | Drive steady traffic while the test environment initiates failover. Use an independent readiness probe and measure error rate and disruption duration. |
| Recovery | Poll a health or business endpoint after the fault and measure time from the disruption to sustained recovery. |
| Dependency degradation | Set the stub or test environment to return slow responses or errors and compare client latency and errors against the normal baseline. |
| Backpressure | Increase producer rate while observing accepted work, rejections, queue depth, and downstream throughput. |
| Multi-tenant isolation | Run foreground and background scenarios with separate tenant identities and evaluate foreground thresholds. |
| API | Check expected statuses and response properties. Measure HTTP or RPC latency and errors. |
| Browser | Run a browser journey and use browser Web Vitals and journey time. |
| Hybrid | Run a small browser scenario alongside a higher-rate protocol scenario. |
| End-to-end | Capture the transaction ID, poll for the final state, and threshold full transaction duration. |
| Batch | Start a job and poll for completion. Sample records processed and track concurrent foreground performance. |
| Queue / streaming | Publish identified messages and match consumer receipts to count delivery and measure latency and backlog drain. |
| Real-time / IoT | Measure connect time and message delivery using WebSockets, MQTT, or a protocol adapter. |
| Reconnect storm | Release a spike of connection attempts against the test endpoint and measure successful reconnects and time to resume delivery. |
| Database / storage | Use a supported extension adapter or a test API exposing the operation. Record query latency, throughput, and contention metrics. |
| File transfer | Upload or download representative sizes and check transferred bytes and duration. |
| Geographic / network | Run the same case from each region or shaped network and compare reports. |
| Baseline | Save a report from a fixed workload and repeat runs to establish normal variance. |
| Regression | Compare a candidate against a matching baseline with explicit tolerances. |
| Configuration comparison | Repeat a controlled workload across configurations and compare the reports. |

The [operations example](examples/operations.json) combines competing workloads, resource samples, and a readiness probe. For the local fixture, set `METRICS_URL` to `http://127.0.0.1:8080/metrics` and `RECOVERY_URL` to `http://127.0.0.1:8080/ready`. For infrastructure experiments, target staging and schedule the scaling event, outage, network condition, or dataset change through that environment's controls. k6 supplies the traffic and probes. Use a device tooling integration for native mobile rendering or hardware performance.

The [capacity sweep](examples/capacity.json) runs three sequential arrival rates and reports latency and dropped iterations for each level. Set meaningful rates and durations for your service. Compare the highest passing level across data sizes or resource configurations.

The example durations, traffic rates, and thresholds are illustrative. Set production-like traffic targets and acceptance criteria from the project being tested. Use sandbox accounts and payment providers for write workflows that interact with external systems.
