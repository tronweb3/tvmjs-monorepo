# HTTP stability harness

<!-- cspell:words Emscripten mktemp -->

This source-only tool drives an actual client HTTP server, then checks its state
against a separate serial reference node after each batch. It does not publish
new runtime APIs or change history retention.

From the repository root:

```sh
# Short observation.
npm run test:stability -w @tvmjs/client -- --seconds=60 --output=/tmp/tvmjs-stability-short

# Full-speed capacity workload with the default RSS guard.
npm run test:stability -w @tvmjs/client -- --output=/tmp/tvmjs-stability-long

# Development workload assumption: up to two clients and five HTTP requests per second in total.
npm run test:stability -w @tvmjs/client -- --seconds=14400 --clients=2 --requests-per-second=5 --batch=100 --max-rss-mib=off
```

Use a new output directory for each run. The script requires installed workspace
dependencies and Node.js 20 or later. It uses local TCP sockets and starts one
server child process. The parent generates load and hosts the reference node.

| Option | Default | Meaning |
| --- | --- | --- |
| `--seconds` | `14400` | Requested load duration, in seconds. |
| `--clients` | `50` | Concurrent HTTP workers, at most 1,000. |
| `--requests-per-second` | Unlimited | Maximum aggregate HTTP request starts per second across all workers. Includes reads and traces. Batch verification pauses reduce the observed rate. |
| `--batch` | `100` | Operations per checked batch; a multiple of 100, at most 10,000. |
| `--max-batches` | Unlimited | Stop after this many verified batches for a fixed-work comparison. |
| `--warmup` | `900` | Seconds before collecting the memory-drift baseline. |
| `--min-transactions` | `1000000` | Transaction-count target for the capacity report. |
| `--p2-max-rss-drift-percent` | Manual review | Optional maximum post-warmup RSS growth for each process for P2. Set this before starting a run if the test plan specifies a quantitative limit. |
| `--max-rss-mib` | `2048` | RSS guard for each process. Pass `off` to continue sampling without stopping on RSS. The report records `maxRssBytes: null` in this mode. |
| `--output` | Timestamped directory under `/private/tmp` | Reports and samples. |

The drift percentage accepts finite nonnegative values. Other numeric options
must be positive safe integers. Each HTTP request has a five-second timeout.
The harness checks the RSS guard every ten seconds and on shutdown.
`SIGINT`/`SIGTERM`, unexpected errors, state differences and RSS violations
produce a failed report and a nonzero exit code. A successful short run exits
zero with `p2.status` set to `incomplete`.

## Workload and checks

Each 100-operation batch contains:

- 40 native operations: signed TRX and TRC-10 transfers.
- 30 contract operations: mint, approval and transfer on a small token fixture,
  constant-product swaps, and 16 storage writes per write transaction from a
  bounded set of at most 1,024 keys.
- 15 expected VM failures: REVERT, nested REVERT, Energy exhaustion, invalid
  jump, stack overflow, and a huge memory request with a small Energy budget.
- 15 constant reads or historical `debug_traceTransaction` requests.

The server uses immediate mining and records actual transaction commit order.
The parent replays that order through a separate node, checks reference receipt
results against the expected failure category, and compares roots, head identity,
transaction counts, pending size, account/asset ledgers and resource/fee counters.
These are local concurrent-versus-serial checks, not java-tron comparisons.
Serial replay introduces verification pauses between load batches; this is not
an uninterrupted 50-client arrival stream. All canonical history remains retained:
there is no reset, pruning or node rotation to reduce measured memory.

The contract runtime is compiled from [Workload.sol](Workload.sol), using standard
Solidity `0.8.33+commit.64118f21.Emscripten.clang` with the Paris target and
optimizer runs set to 200. The checked-in [contracts.json](contracts.json) records
the compiler version, compiler binary hash, source hash and settings. To regenerate
it, install that exact compiler separately and make it resolvable to
`node packages/client/test/stability/compile.mjs`; the workload itself does not
need a compiler. The compiler and contract fixtures are not TRON compiler
differential evidence. Accounts, code, assets and initial pool balances are seeded.
This router is a small fixture, not Uniswap or SunSwap.

Historical traces request the diagnostic tracer. At least one response must
match the requested transaction ID, diagnostic schema and expected result to
satisfy the lightweight diagnostics gate. Production swap coverage requires a
separate workload using a production contract.

## Outputs and gates

For the paced development run, verify at least 14,400 elapsed load seconds,
successful batch comparisons throughout, and zero unexpected errors, HTTP
timeouts or requests over five seconds. Record the observed rate from
`observed.completedRequestsPerSecond`. To assess memory, review both processes'
RSS and major-GC heap observations after warmup alongside retained transaction
and block counts. Compare the increase per transaction with the measured cost
of keeping the same workload's history. Investigate growth beyond that cost
or growth that accelerates as the run proceeds. Document the memory assessment
with the measurements. The 50-client capacity gates below are reported separately.

- `progress.json`: latest completed batch and counters.
- `metrics.jsonl`: raw observations of server RSS/heap/external memory, CPU,
  GC count/duration, major-GC observations, retained history and supervisor memory.
- `server.log`: server stdout/stderr, when produced.
- `report.json`: final configuration, observations, failure, acceptance gates,
  platform information, base commit and SHA-256 hashes of the measured sources.

Event-loop P99 is cumulative over the load period, measured in the server with
Node's event-loop delay monitor; it is separate from HTTP latency. CPU percent
is per-core process CPU use over each sample interval. GC observations are
passive; `heapAfterMajorGc` is sampled when the GC observer runs and is not a
forced-GC retained-heap measurement. The serial reference can itself consume
substantial memory, so it has the same RSS guard as the server.

Report schema version 2 replaces the combined `formalAcceptance` and `gates`
fields with `p2` and `capacityChecks`. Read `status` for process completion.
For P2, a full four-hour run with all batches verified and no execution errors
or hangs yields `pending_review` until the memory evidence is assessed. If the
test plan sets `--p2-max-rss-drift-percent`, both processes must stay within
that limit for P2 to pass. Missing or overlapping measurement windows leave
memory pending. Record any manual assessment alongside the original report.

RSS drift compares the first and last five-minute median windows after the
configured warmup. The report records server and supervisor drift separately.
Capacity checks report 50 clients, the configured transaction target, server
event-loop P99 at most 30 ms, server RSS drift at most 8% after at least 15
minutes of warmup, and diagnostic and production swap coverage.

Generated reports, raw samples and summaries belong in local output directories.
The `results/` directory beside this README is ignored by Git. Retain the final
report with its source hashes when investigating a run, and record its actual
status and workload configuration.

## CPU and heap sampling

Run the following from the repository root on Node 22.21 or later to sample
both the load generator and the HTTP server. Node writes profiles by process
and thread ID. Use a run with profiling disabled and the same batch count for latency
comparisons. Heap profiles sample allocations still live at shutdown, when
the load generator may already have released its reference node.

```sh
profile_dir=$(mktemp -d)
NODE_OPTIONS="--cpu-prof --heap-prof --diagnostic-dir=$profile_dir" \
  node --import tsx --conditions=typescript packages/client/test/stability/run.ts \
  --seconds=120 --clients=50 --max-batches=24 --output="$profile_dir"
```
