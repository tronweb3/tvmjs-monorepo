# @tvmjs/client

<!-- cspell:words getnowblock getnodeinfo getchainparameters TAPOS undelegating blackhole undelegation selfdestructs -->

`@tvmjs/client` is a local TRON development node.

It creates an independent local chain with deterministic development accounts, the TRON HTTP API, and development controls for blocks, time, and chain state. It supports immediate and interval mining.

## Installation

```sh
npm install --save-dev @tvmjs/client
```

Node.js 20 or later is required.

## Starting the client

Run the client from the command line or from a Node.js program.

### Command line

```sh
npx tvmjs
```

The client listens at `http://127.0.0.1:9090` by default.

Startup prints development-account addresses, balances, mnemonics, and private keys.

```sh
npx tvmjs --port 9091
npx tvmjs --host 127.0.0.1
npx tvmjs --init ./devnet.json
```

Read the current head block:

```sh
curl http://127.0.0.1:9090/wallet/getnowblock
```

Show every command-line option:

```sh
npx tvmjs --help
```

### Start an HTTP service from a program

```ts
import { startHttpServer, TronNode, TronProvider } from '@tvmjs/client'

const node = await TronNode.create({
  runtime: { logger: console }
})
const provider = new TronProvider(node)

const started = await startHttpServer(provider, {
  host: '127.0.0.1',
  port: 9090
})

console.log(`Client is listening at ${started.url}`)
```

### Use a node directly in a program

Use `node.tre`, `node.admin`, and `node.debug` for development controls. Use `provider.request()` to query the chain and submit transactions:

```ts
import { TronNode, TronProvider } from '@tvmjs/client'

const node = await TronNode.create()
const provider = new TronProvider(node)

await node.tre.mine(2)

const block = await provider.request({ method: 'wallet/getnowblock' })

console.log(block.block_header.raw_data.number)
```

Use `node.admin.accounts()` to retrieve the mnemonics and private keys for configured and temporary development accounts.

## Configure the local chain

The command line and programmatic APIs share the same initial-state configuration:

- From the command line, pass a JSON file with `--init ./devnet.json`.
- In a program, pass the configuration object to `TronNode.create()`.

The three initial-state properties are optional:

| Property | Effect when present |
| --- | --- |
| `mnemonic` | Configures development accounts derived from a mnemonic. |
| `accounts` | Adds accounts with specified private keys alongside the derived development accounts. |
| `chainParameters` | Overrides selected local-chain parameters. |

By default, the client derives ten development accounts from its built-in mnemonic, each with a balance of 10,000 TRX.

1 TRX = 1,000,000 sun. Write large balances as strings to preserve their exact integer value in JSON.

### Derived development accounts

Use `mnemonic` to choose the accounts the client derives at startup. It accepts either a BIP-39 mnemonic string or an object:

```json
{
  "mnemonic": {
    "phrase": "<local BIP-39 mnemonic>",
    "count": 3,
    "balance": "5000000"
  }
}
```

| Field | Required | Description |
| --- | --- | --- |
| `phrase` | Yes, for the object form | BIP-39 mnemonic used to derive the accounts. |
| `count` | No | Number of accounts to derive. Defaults to `10`; maximum `100`. |
| `balance` | No | Initial balance of each derived account, in sun. Defaults to `10000000000` (10,000 TRX). |

### Additional accounts

Use `accounts` to create accounts from private keys in addition to the derived development accounts:

```json
{
  "accounts": [
    {
      "privateKey": "<local development private key>",
      "balance": "250000000"
    }
  ]
}
```

| Field | Required | Description |
| --- | --- | --- |
| `privateKey` | Yes | 32-byte hexadecimal private key. |
| `balance` | No | Initial balance in sun. Defaults to `10000000000` (10,000 TRX). |

### Chain parameters

Use `chainParameters` to override individual local-chain settings:

```json
{
  "chainParameters": {
    "energyFee": 100,
    "freeNetLimit": 5000,
    "unfreezeDelayDays": 1
  }
}
```

`chainParameters` values must be non-negative safe integers represented as JSON numbers, at most `9007199254740991` (`Number.MAX_SAFE_INTEGER`). Each parameter's own limits also apply. Node creation rejects larger numbers because parsing them can lose precision. Parameters omitted from the configuration retain their defaults.

### Program runtime

In a program, add optional `runtime` settings alongside the initial-state properties in `TronNode.create()`:

| Property | Purpose |
| --- | --- |
| `runtime.logger` | Receives formatted node logs, including initialization and block production. Use `console` to print them to the terminal. |
| `runtime.common` | Configures supported options from `@tvmjs/common`: `eips`, `activatedProposals`, `params` and `forkVersion` (java-tron fork version for fork-gated rules, default `4.8.2.3`). |
| `runtime.maxTraceBytes` | Safe integer allocation budget per debug trace in bytes. Minimum 64 KiB; default 32 MiB. Smaller settings are rejected at startup; RPC options cannot override it. |

`wallet/getnodeinfo` reports the fixed java-tron response baseline `4.8.2.3`
(build `18830`). Selecting an earlier `runtime.common.forkVersion` changes
fork-gated execution checks; it does not change this reference-version label.
The admin routes and HTTP `Server` header report the installed TVMJS version.

`wallet/getchainparameters` reports P65, P89, P95, P96 and P97 from their execution
proposal selections. Lists replace the defaults, so enabling Blob compatibility
instructions alongside the default gates uses `[65, 89, 96]`.
`getAllowOptimizeTvmStorage` is fixed at `1` for this local profile's full-slot
logical storage addressing. P99-off legacy aliases, Java storage-row formats
and old-row migration are unsupported; the parameter does not imply matching
Java state roots. New-state P99-on logical read/write comparisons pass against
45 captured Java storage/VM cases. Proposal 102 belongs to a later reference
release and is not reported by this baseline.

### Proposal 99 full-slot storage

Use `runtime.common.activatedProposals: [65, 96, 99]` to explicitly declare
P99 while retaining the default gates. It requires `forkVersion >= '4.8.2.3'`.
Defaults remain `[65, 96]`; omitting P99 keeps the same full-slot local
addressing, rather than selecting Java's unsupported P99-off storage mode.
`getAllowOptimizeTvmStorage = 1` describes this local addressing regardless of
the explicit selection. Contract versions 0/1 use independent full slots.
Old-format data migration, Java storage roots and P99-off aliases are outside
the supported scope. See [storage comparison scope](../tvm/README.md#proposal-99-full-slot-storage).

### Proposal 96 validation

The client enables P96 and explicitly selects CLZ (`eips: [7939]`) by default.
To test P96 alone, pass `runtime.common.eips: []` and a complete proposal list;
omitting P96 alone leaves explicitly selected CLZ available.
Native client regressions replay the VM subset of 184 captured java-tron
v4.8.2.3 MODEXP/P256/CLZ cases through constant calls, receipts and historical
trace, under immediate and interval mining. They compare execution Energy,
return bytes and stored state. Non-REVERT constant-call exceptions retain
the request-error response shape without `energy_used`; receipts and trace
still report the execution outcome and Energy. These comparisons use Java VM
outputs and do not establish Java wallet/resource-envelope compatibility.

206 additional [signature/permission cases](../tvm/test/testdata/javaTronSignatures.json)
cover 0x09/0x0a, P96 shapes, exact permission weights, the duplicate-signer fork
and nested rollback. Native calls, receipts and trace replay these under both
mining modes; wallet permission-update broadcasts also feed the captured
two-signer case. This validates the local permission data path against Java VM
outcomes; full Java wallet/resource settlement remains a separate check.
Malformed inputs now follow Java's logical-false 0x09 decoder fallback and
0x0a caller-frame failure. See [signature semantics](../tvm/README.md#precompiles).

[189 additional Java guard/name cases](../tvm/test/testdata/javaTronGuards.json)
cover SELFDESTRUCT rollback and beneficiaries, deployment hash fields and error
priority, and strict protobuf name parsing across forks 4.8.2.1/4.8.2.2/4.8.2.3.
Receipts and trace retain constructor output for deployment hash rejection and
unaffordable code deposits. Raw `SmartContract.name` bytes must be valid UTF-8
at every fork, before name-length checks; malformed names are rejected with
`Cannot get CreateSmartContract from transaction`. Every repeated name field
must parse, and the last occurrence supplies the name. Signed bytes, transaction
IDs and signatures are preserved. These captures validate Java VM/actuator
behavior and local integration, not full Java wallet/resource settlement.

### Proposal 95 block hash history

Enable P95 explicitly with `runtime.common.activatedProposals: [65, 95, 96]`
to retain the default P65/P96 gates. It requires `forkVersion >= '4.8.2'`;
the TRON profile already supports the runtime's PUSH0 instruction.

The client installs java-tron v4.8.2.3's 83-byte `BlockHashHistory` runtime at
`410000f90827f1c53a10cb7a02335b175320002935` before the first produced block's
transactions. Each block writes its parent TRON block ID to slot
`(blockNum - 1) % 8191` before running transactions. Contracts can STATICCALL
that address with a single 32-byte block number to read up to 8191 prior
blocks. The current block, future blocks, older heights and calldata of any
other length revert. Activation does not backfill earlier blocks and does
not create a deployment transaction or charge Energy for the system write.

Installation and parent-hash writes share the block's rollback scope. Code
or contract metadata already at the address skips installation once; the
client then leaves that foreign storage alone. An ordinary account already
there keeps its balances, assets and permissions while its acquired
delegated resources are cleared as it becomes a contract.

This local node projects startup activation into its first produced block;
governance and maintenance-time proposal changes remain unsupported. Pending
admission runs without the next block's system write. Direct Common/TVM/VM
construction does not install this contract. P95 does not enable Ethereum
EIP-2935/7709 or extend BLOCKHASH beyond its existing 256-block window.
[103 real Java P95/P89 cases](../tvm/test/testdata/javaTronHistory.json)
validate 16 installation/store scenarios, 23 history-runtime executions and
64 P89 executions. Installation tests compare account balances/assets/permissions,
acquired and outgoing delegated resources, foreign-code/metadata conflicts,
ring writes and rollback. Native client tests replay P89 cases through constant
calls, immediate/interval mining, receipts and trace. P95 receipt/trace tests
compare measured runtime branches and Energy using this local chain's parent
IDs. TVM tests replay the history-runtime cases at the recorded heights and
slots. Captures use the actual Java utility, Storage and VM/Repository; they do
not test maintenance governance or full Java wallet/resource settlement.

### Native transaction resource settlement

[36 signed Java transaction captures](./test/testdata/javaTronSettlement.json)
exercise `Manager.processTransaction`, including signature/TAPOS validation,
bandwidth charging, VM execution and Energy settlement. P97 on/off cases
compare receipts, balance changes, resource usage/windows, origin subsidies,
logs and storage with TVMJS broadcasts and historical trace. Accounts and
contracts are seeded directly, and block references are synthetic; these
cases do not validate staking actuators, consensus or maintenance governance.
Local TAPOS/transaction IDs differ while serialized sizes and billing inputs
match. Capture inputs, source, tools and environment are bound by hashes;
repeated Java results are identical.

Stake 2.0 updates recovery windows with P97 both off and on. During block
execution resource billing uses the committed parent head's time. A Java
v4.8.2.3 edge case is preserved: a successful zero-Energy call with origin
subsidy can retain the origin's budget reservation in account usage, although
the receipt bills zero Energy. This reservation rolls back if block production
fails. Opcode Energy exhaustion returns detailed Java runtime text; its
`OUT_OF_ENERGY` receipt result stays unchanged.

[28 signed staking sequences](./test/testdata/javaTronStake.json) add 108
actual Java Manager transactions across P97 off/on and bandwidth/Energy.
They validate fractional freeze weights, delegation and partial/full return,
locked delegation before/at/after expiry, pending-unfreeze cancellation,
matured withdrawal and cancellation with mixed maturity. Every transaction
compares fees, balances, frozen/delegated/acquired amounts, usage/windows,
pending entries, global weights and delegation records. Rejected transactions
leave the state unchanged; failed local blocks are rolled back and retried.

When undelegating, both P97 modes preserve the remaining recovery windows and
include the receiver's legacy frozen/acquired balance in the proportional
usage calculation. P97-off window merging retains Java long overflow; the
wallet actuator's proportional ratios remain double arithmetic. Usage and
legacy receiver entries are explicitly seeded between transactions; this is
separate from the signed staking transactions and does not validate reward
voting, governance or consensus.

[72 bandwidth/account-creation scenarios](./test/testdata/javaTronBandwidth.json)
compare 76 signed Java Manager transactions with P97 off/on, both legacy asset
names and token IDs. Coverage includes issuance sponsorship and quota fallback,
issuer-originated transfers, usage decay, TRX/TRC-10/explicit account creation,
exact fee balances, rejected transactions and failed-block retry. Issuance,
account, stake and usage state is seeded explicitly; asset issuance execution,
global free-bandwidth exhaustion, fee pools and consensus are outside these cases.

`chainParameters.createNewAccountBandwidthRate` sets the staked bandwidth cost
per transaction byte when creating an account (default `1`). The receipt reports
the multiplied usage. When this quota is insufficient, the sender pays the flat
`createAccountFee`; the free allowance and asset sponsorship are skipped. A rate
of `0` charges no bandwidth, while the system-contract creation fee still applies.
Issuer-originated token transfers also try issuance sponsorship, including the
public pool; Java's final issuer write preserves its original per-asset holder
ledger. Free and asset bandwidth recovery rounds to integer usage before adding
new bytes, whether P97 is off or on.

### Transaction fee pool

Set `chainParameters.allowTransactionFeePool: 1` to collect ordinary paid
bandwidth and eligible Energy fees for the block producer. It defaults to `0`
and requires `forkVersion >= '4.1.2'`. Multisign, memo, account-creation fees
and OUT_OF_TIME Energy fees remain burned. REVERT and OUT_OF_ENERGY Energy
fees remain eligible for the pool. `TransactionInfo.packingFee` reports eligible
fees and retains bigint precision on the program API.

The pool pays at each block, including an empty block. With delegation enabled,
the producer receives its configured brokerage and the remaining voter share
stays reserved. With delegation disabled, the producer receives the whole pool.
This does not add voting, voter claims or maintenance governance. The existing
profile continues to use blackhole optimization; legacy blackhole accounting
is outside this feature. Pending execution and failed blocks isolate these
balances together with receipts and account changes.

[76 real Java fee scenarios](./test/testdata/javaTronFees.json) compare 78 signed
transactions across P97 and fee-pool switches, 1/2/3 signers, memo/creation fees,
insufficient balances, successful/failed VM execution, and empty/nonempty block
payout. Java runs Manager.processTransaction in an unsigned candidate block and
invokes Manager's real reward payout; this is not full consensus validation.
Accounts, permissions, stake and contracts are seeded explicitly. Repeated
captures are identical. Local tests check pending isolation, failed-block retry,
receipt/trace consistency and producer/voter-reserve/burn accounting.

### Shared free bandwidth and block resource settlement

Free bandwidth requires both the sender's `freeNetLimit` and the chain-wide
`publicNetLimit` to cover the whole transaction. The shared limit defaults to
`14_400_000_000`. When either quota is exhausted, billing falls back to the
sender's paid bandwidth; staked bandwidth is tried before either free quota.
Shared usage recovers over the fixed daily window, and failed transactions or
blocks preserve the previous ledger. Empty blocks do not persist unused decay.

VM frozen-Energy budgets use whole-TRX weights, including caller and origin
subsidies. Wallet Stake 2.0 resource queries retain fractional weights. For
example, a stake below 1 TRX can produce a nonzero wallet resource quota while
contributing no Energy to the VM's execution budget. Pending block Energy starts
from zero. Adaptive updates observe the committed parent's slot and run once
after all transactions; the updated limit applies to subsequent blocks.

[42 real Java block-resource sequences](./test/testdata/javaTronBlockResources.json)
cover 88 candidate-block boundaries and 74 signed transactions with P97 off/on.
They compare shared usage/time, caller/origin resources/windows, costs, receipts,
Energy averages/current limits and fee rewards. Mixed successful and failed
execution, empty blocks, fractional stake and lower/upper clamps are included.
The Java collector runs Manager.processTransaction, EnergyProcessor boundary
updates and Manager's reward payout in processBlock order, then advances the
stored head. This validates those stages together; it does not run complete
processBlock consensus/maintenance or compare physical roots. Fixtures seed
accounts, contracts, stake and starting resource state explicitly. Offline tests
also verify pending isolation, trace and rollback/retry after actual block sealing.

### Proposal 97 resource calculation

Use `runtime.common.activatedProposals: [65, 96, 97]` to enable P97 while
retaining the default gates. P97 requires `forkVersion >= '4.8.2'` and remains
off by default. It applies exact integer conversions and int64 result checks
to supported bandwidth/Energy quotas, usage and account recovery windows.
Wallet Stake 1.0 quotas use whole-TRX weights; Stake 2.0 queries preserve fractional
weights until the final division. VM budgets use whole-TRX weights as described above. Usage transferred by wallet undelegation carries
its remaining recovery window. The original Java double decay and wallet
delegation-ratio calculations remain in use under P97.

Valid intermediate products can exceed int64; the conversions checked by
Java's `longValueExact` reject results outside int64 and roll back the write.
Program resource-usage fields return `number` within the safe integer range
and `bigint` above it. HTTP returns exact JSON numeric literals in both cases.
P97-off arithmetic is retained. VM resource/voting instructions remain unsupported.
The arithmetic layer matches 25 captured cases from the fixed v4.8.2.3 Java
ResourceProcessor/EnergyProcessor/AccountCapsule in Docker, replayed offline
with input and provenance checks. This does not validate full transactions,
wallet receipts or FullNode behavior; those differential checks remain pending.

### Adaptive global Energy limit

Set `chainParameters.allowAdaptiveEnergy: 1` to adjust the global Energy quota
after each produced block. This is independent of P97; adaptation is off by
default and requires `forkVersion >= '3.5'`. P97 chooses exact conversion and
overflow checks for its arithmetic. Historical configurations without P97
retain the Java long wrap behavior.

| Chain parameter | Default and meaning |
| --- | --- |
| `totalEnergyLimit` | Base/minimum quota; defaults to the configured `totalEnergyCurrentLimit`, or 180,000,000,000. |
| `totalEnergyCurrentLimit` | Initial quota; defaults to the configured base when only the base is supplied. |
| `adaptiveResourceLimitTargetRatio` | 10, in public proposal units (1–1000). Target usage is `base / (1440 × ratio)`. |
| `adaptiveResourceLimitMultiplier` | 1000 (1–10,000). Maximum quota is `base × multiplier`. |

Before transactions, the block usage counter resets. After transactions, the
client updates the one-minute usage average at the parent block's slot, as
java-tron's Manager/EnergyProcessor do before updating the head timestamp.
Usage above the target contracts the quota by `99/100`; otherwise it expands
by `1000/999`. The result is bounded by the base and maximum and takes effect
for subsequent transactions. Empty blocks also update the average and quota.
Staked and origin-subsidized Energy count toward usage; from fork 3.6.5,
fee-funded Energy counts as well, including failed VM executions.

Current quota and average usage are chain state, exposed by wallet queries.
`node.config` remains the startup configuration. Failed blocks restore all
statistics and quota changes; pending execution and trace replay stay isolated.
Large quotas retain bigint precision in program replies and exact JSON numbers
over HTTP. Constant calls and estimates leave adaptation unchanged. This is
independent of the unsupported per-contract Dynamic Energy penalty mechanism.
Thirty captured Java cases verify the adaptive arithmetic in both P97 modes;
full wallet/block differential validation remains pending.

## Implemented functionality

The client currently implements:

- Account creation, account queries, balance queries, and resource queries
- Block queries, transaction construction, transaction broadcast, transaction queries, and receipt queries
- Contract deployment, contract calls, constant calls, energy estimation, and contract-information queries
- Stake 1.0 and Stake 2.0 freezing, unfreezing, withdrawal, and resource delegation
- TRC-10 issuance, transfer, queries, updates, and frozen-supply handling
- Node information, chain parameters, energy prices, and bandwidth prices
- Local mining, time control, balance changes, code changes, storage changes, and execution tracing

The following functionality is not yet implemented:

- Voting, proposals, and governance flows
- Witness management and witness-voting flows
- Exchange, market matching, and market-order flows
- Shielded-transaction and zero-knowledge-proof flows
- Historical-balance and historical-state queries

## Development JSON-RPC

`POST /tre` accepts JSON-RPC 2.0 development requests.

### Chain controls

The client mines each transaction in its own block by default. Set `tre_blockTime` to a positive number of seconds to mine at regular intervals, collecting pending transactions into each block. Set it to `0` to return to immediate mining. Use `tre_mine` to mine blocks on demand and process pending transactions.

| Method | Parameters | Behavior |
| --- | --- | --- |
| `tre_mine` | `[]` or `[{ blocks }]` | Mines 1 to 100 blocks; defaults to 1. |
| `tre_increaseTime` | `[seconds]` | Advances chain time, mines a block, and returns the new block timestamp in milliseconds. |
| `tre_blockTime` | `[seconds]` | Sets the mining interval in seconds, from 0 to 60. |

Switching to `0` drains pending transactions into separate blocks before the mode changes. If a block fails, already committed blocks remain, and the previous interval and timer stay active for the remaining queue. The JSON-RPC error uses code `-32000` and includes `data` with `requestedBlockTime`, `activeBlockTime`, `committedTransactionIds`, and `pendingTransactionIds` (64-character hexadecimal IDs without `0x`). Programmatic calls throw `BlockTimeChangeError` with the same `data` and the original `cause`. These lists describe the queue at failure; query transaction receipts before retrying because interval mining continues.

Mine three blocks:

```sh
curl http://127.0.0.1:9090/tre \
  --header 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tre_mine","params":[{"blocks":3}]}'
```

### State controls

| Method | Parameters | Behavior |
| --- | --- | --- |
| `tre_setAccountBalance` | `[account, balance]` | Sets the balance of `account` to `balance` sun, then mines a block. |
| `tre_setAccountCode` | `[account, code]` | Writes runtime code at `account`, then mines a block. |
| `tre_setAccountStorageAt` | `[account, slot, value]` | Writes `value` at `slot` for `account`, then mines a block. |
| `tre_unlockedAccounts` | `[accounts]` | Adds accounts to the unsigned-broadcast allowlist. |

`account` accepts either:

- A Base58Check address
- A hexadecimal address: a 20-byte address may be passed directly, and the `0x` prefix and `41` network prefix are each optional

`balance` is a non-negative integer in sun. It accepts a JSON number, a decimal string, or a lowercase `0x`-prefixed hexadecimal string. Use strings for balances above JavaScript's safe integer range.

In HTTP JSON-RPC requests, `code`, `slot`, and `value` are `0x`-prefixed hexadecimal strings.

### Debug methods

| Method | Parameters | Result |
| --- | --- | --- |
| `debug_traceTransaction` | `[txid, options?]` | By default (`tracer: 'structLogger'`), execution status, VM energy usage (`gas`), return value, and opcode trace (`structLogs`). With `tracer: 'diagnostic'`, a versioned lightweight execution and failure summary (`TransactionDiagnosticTrace`). |
| `debug_storageRangeAt` | `[block, txIndex, address, startKey, limit]` | Current storage entries and a `nextKey` pagination cursor. |

In HTTP JSON-RPC requests, `txid` is a 32-byte hexadecimal string with a `0x` prefix.

Traces include all steps and all memory words by default (`tracer: 'structLogger'`), subject to the node's allocation budget. `limit` accepts a non-negative safe integer: `0` means unlimited steps, and a positive value captures only the first requested number of steps while execution continues. `failed` describes transaction execution, independently of an explicit capture limit. `disableStorage`, `disableMemory` and `disableStack` accept booleans. `timeout` accepts a positive number in milliseconds or a duration string with `ms`, `s`, `m` or `h` units (default `5s`, maximum `24h`); expiration returns an error. Invalid options return JSON-RPC `-32602`.

#### Lightweight diagnostic tracer (`tracer: 'diagnostic'`)

`limit`, `disableMemory`, `disableStack` and `disableStorage` apply only to
`structLogger`. JavaScript callers can omit these options or pass `undefined`.
Passing a defined value with `diagnostic` returns JSON-RPC
`-32602`. Both modes reject unknown option names, including unknown fields
inside `tracerConfig`. Configure `maxTraceBytes` on the node at startup.

Inspired by Hardhat/geth tracers, passing `{ tracer: 'diagnostic', tracerConfig? }` replays the transaction in isolation without collecting per-step `structLogs` snapshots, reducing memory overhead for long-running calls while preserving timeout guards and call/return-data budgets.

`tracerConfig` (only valid when `tracer` is `'diagnostic'`):

| Field | Default | Meaning |
| --- | --- | --- |
| `includeCalls` | `true` | Include aggregated call frames in `calls`. Set to `false` for minimal summaries. |
| `maxCallFrames` | `256` | Integer from 1 to 4,096 inclusive. Additional call frames set `callsTruncated: true`. |
| `maxReturnDataBytes` | `4096` | Integer from 0 to 1,048,576 (1 MiB) inclusive. Caps the raw bytes captured from each return or revert payload. |

The diagnostic payload is pure JSON (`schemaVersion: '1.0.0'`) containing:

- **Status & outcome codes**: `status` (`'SUCCESS' | 'FAILED'`), `code` (`'SUCCESS'`, `'REVERT'`, `'OUT_OF_ENERGY'`, `'OUT_OF_TIME'`, `'BAD_JUMP_DESTINATION'`, `'ILLEGAL_OPERATION'`, `'STACK_TOO_SMALL'`, `'STACK_TOO_LARGE'`, `'STATIC_STATE_CHANGE'`, `'OUT_OF_MEMORY'`, `'INVALID_CODE'`, `'CREATE_COLLISION'`, `'TRANSFER_FAILED'`, `'UNKNOWN'`), and `hasInternalFailure`.
- **Energy & metrics**: `energy` (`limit`, `used`, `remaining`, `execution`, `memory`, `precompile`, `refund`, optional step `deficit`, and receipt `billing`), plus `metrics` (`steps`, `maxDepth`, `peakMemoryBytes`, `storageReads`, `storageWrites`, `transientReads`, `transientWrites`, `internalCalls`, `contractCreations`, `selfdestructs`, `logOpcodes`, `committedLogs`, `failedInternalCalls`).
- **Failure & revert decoding**: `failure` (transaction-level root cause with `scope`: `'transaction' | 'propagated_internal_call' | 'whole_transaction_abort'`) and `internalFailures` (including caught internal call failures with `scope: 'caught_internal_call'` even when the outer transaction succeeded). Standard `Error(string)` (`0x08c379a0`), `Panic(uint256)` (`0x4e487b71`), and custom 4-byte error selectors are decoded alongside the failing `location` (`contract`, `codeAddress`, `pc`, `opcode`, `depth`, `callIndex`).
  `metrics.failedInternalCalls` counts failed internal frames, including ancestors of a transaction-wide abort. `internalFailures` contains at most 64 retained failure summaries rather than one entry per failed frame; its order is not guaranteed to be chronological. Use `calls` for individual frame outcomes.
- **Call context**: `calls` hierarchy (`index`, `parentIndex`, `depth`, `type`, `from`, `to`, `selector`, `energyLimit`, `energyUsed`, `status`, `revertedByAncestor`, `decodedRevert`, `failingLocation`).

HTTP JSON-RPC example:

```sh
curl http://127.0.0.1:9090/tre \
  --header 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"debug_traceTransaction","params":["0x<txid>",{"tracer":"diagnostic","tracerConfig":{"includeCalls":true}}]}'
```

Programmatic script example: see [examples/diagnoseTransaction.ts](./examples/diagnoseTransaction.ts).

Each node runs one transaction trace at a time and accepts up to 32 waiting requests across HTTP, provider and direct API calls. Both tracers share this FIFO queue. When the queue is full, new requests receive `trace queue full` (JSON-RPC `-32000`) and can retry after a slot opens. Each request creates its VM copy when its turn begins. The trace timeout covers replay, so total response time can include additional time in the queue. Mining can continue during replay.

Each trace has a default 32 MiB allocation budget, configurable at node startup with `runtime.maxTraceBytes`. Before copying data, the tracer charges conservative estimates for step objects, hex memory and stack words, storage snapshots, nested-frame bookkeeping and the encoded return value. Charges are cumulative and not refunded. Exceeding the budget aborts replay, discards its writes and returns `trace size limit exceeded` (HTTP JSON-RPC `-32000`), without a partial trace. This estimate is not an exact JavaScript heap limit and does not cover VM execution memory or transport serialization. Disabling memory/stack/storage capture or setting a positive step limit reduces trace allocations; neither `limit: 0` nor a longer timeout bypasses the budget.

For `debug_traceTransaction` errors with JSON-RPC code `-32000`, clients can
use `error.data.reason` to distinguish `TIMEOUT`, `BUDGET`, `QUEUE_FULL`,
`UNAVAILABLE` (the transaction cannot be traced), and `REPLAY` (an internal
failure). Internal failures return the public message `trace replay failed`.
Direct API and provider callers can import `TraceError` from `@tvmjs/client`
and use `instanceof TraceError` to read the typed `reason` property.
The package also exports the `TraceErrorReason` type.

`debug_storageRangeAt` reads the current chain head; `txIndex` must be `0`.
Row keys and `nextKey` are 48-byte synthetic cursors, returned as 96 hex digits
without `0x`. With `addrHash = keccak256(TRON21 address || trxHash)` when the
contract has a nonzero CREATE2 transaction hash, or `keccak256(TRON21 address)`
otherwise, the cursor is `addrHash[0:16] || keccak256(addrHash || fullSlot)`.
This preserves distinct full slots whose low 128 bits coincide. It uses the
local full-slot profile even when P99 is omitted, and is not a physical MPT
database key or a raw slot. Ordering and cursor values have changed; discard
old cursors and restart pagination with `startKey: null` after upgrading.

## Administration endpoints

| Path | Description |
| --- | --- |
| `GET /admin` | Returns the client name and version. |
| `GET /admin/accounts` | Returns development-account addresses, current balances, and credentials as text. |
| `GET /admin/accounts-json` | Returns mnemonics and private keys for configured and temporary development accounts as JSON. |
| `POST /admin/temporary-accounts-generation` | Creates new temporary development accounts. |
| `POST /admin/accounts-generation` | Resets all development-account balances to `mnemonic.balance` and mines a block. |

### Create temporary development accounts

`POST /admin/temporary-accounts-generation` creates a new account group from a random mnemonic, resets all development-account balances to the same value, and mines a block. Parameters remain in the query string.

| Parameter | Description |
| --- | --- |
| `accounts` | Number of accounts to create; defaults to `10`; maximum `100`. Use `0` to reset balances without adding accounts. |
| `defaultBalance` | Balance assigned to all development accounts, in whole TRX. When omitted, uses the balance configured by `mnemonic.balance` (10,000 TRX by default). |

The response is the complete text account list, including addresses, current balances, mnemonics, and private keys.

## Stability testing

From a source checkout, run `npm run test:stability -w @tvmjs/client` for the
four-hour HTTP workload. See the [stability harness](test/stability/README.md)
for shorter runs, state verification, resource limits and recorded results.
The workload validates lightweight diagnostic traces over HTTP and reports
P2 stability and capacity checks separately. Git ignores reports and samples
saved under `test/stability/results/`.

## Development credentials

CLI startup output and account-administration endpoints include development mnemonics and private keys.

Store mnemonic and private-key values in local files excluded from version control. Keep credential-bearing logs private and restrict access to account-administration endpoints.

The HTTP server exposes CORS on the standard TRON surface. Development controls under `/admin` and `/tre` accept loopback Host values by default, the configured Host when an explicit address is used, and any valid Host when `host: '*'` is selected. They still reject browser cross-origin requests. Use `TronNode` / `TronProvider`, TronBox, or another non-browser client for those controls.

## License

[MPL-2.0](./LICENSE)
