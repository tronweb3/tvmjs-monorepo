<!-- cspell:ignore dataloadn datasize datacopy coldsload -->

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](http://keepachangelog.com/en/1.0.0/)
(modification: no type change headlines) and this project adheres to
[Semantic Versioning](http://semver.org/spec/v2.0.0.html).

## 1.3.0

- Clear transient storage after top-level call and deployment checkpoint cleanup, including `OUT_OF_TIME` and early returns.
- Require non-negative safe integers for `Memory` offsets, lengths and range ends. Preserve zero-length `MCOPY` and call output semantics for unused full-width offsets.
- Expose an isolated zero-padded copy-on-write snapshot lazily via `step.memory` (preserving even deferred reads after execution) and allow tracers to opt out via `TVM.captureStepMemory = false`.
- Scan `MODEXP` exponent bytes directly without copying shrinking `BigInt` values, preventing quadratic CPU and allocation blowups on long exponents under non-Osaka profiles.
- Isolate BN254 precompile output buffers and propagate unexpected host errors instead of converting them to VM errors.
- Expose journal checkpoint depth and keep journal and call-frame bookkeeping aligned when a StateManager consumes a checkpoint during commit or revert.
- Check the required stack depth before charging memory expansion for `MSTORE`, `MSTORE8` and `LOG` instructions; reject negative `Stack.peekAt()` offsets and avoid assigning transfer permissions to code-only synthetic call contexts.
- Return a failed deployment result when the caller has insufficient TRX or TRC-10 balance. Preserve enclosing journal checkpoint depth during transaction cleanup.

- Preserve constructor revert data and EF-prefixed runtime bytes on deployment failure. Apply the invalid-code, code-deposit and contract hash checks in Java order.
- Emit step events and Energy details when CALL overhead exceeds the available Energy. Expose paid memory expansion on out-of-energy failures.

- Include java-tron's opcode name, invocation Energy limit, opcode cost and previously used Energy in `TVMError.detail` when the full opcode charge is unaffordable. Keep the `OUT_OF_GAS` error identifier, rollback and full-budget consumption. Client receipts/constant calls now expose this detail instead of only `out of gas`. Verify exact SSTORE failure text against signed transactions processed by the real fixed-version Java Manager across three networks and two StateManagers; older captures that only recorded OUT_OF_TIME detail retain that narrower comparison scope.

- Add 103 real java-tron v4.8.2.3 P95/P89 reference cases with input/source/environment hashes and identical repeated raw outputs. Replay 87 VM cases across three networks and Simple/cached-prefixed Merkle state in Node/Chromium: P89/P96 gating, stack/Energy boundaries, child rollback and the P95 history runtime's window/calldata/system-caller branches. The 16 Java installation/store cases are checked in client tests. Production execution behavior is unchanged; governance, full wallet settlement and physical roots remain outside these captures.

- Replay 123 execution cases from 189 real java-tron v4.8.2.3 guard/name captures, bound to fixed inputs, source and environment hashes. Cover SELFDESTRUCT markers/beneficiaries, nested rollback, deployment hash flags, empty initcode and error priority across three fork versions, three networks and Simple/cached-prefixed Merkle state. Preserve constructor output when the top-level code-saving hash guard rejects the transaction or the code deposit is unaffordable; state/log rollback and full Energy charging remain in force. The other 66 captures validate protobuf names in client tests. Wallet settlement, physical roots and machine-time limits are outside these captures.

- Align 0x09/0x0a decoding with 206 captured java-tron v4.8.2.3 VM cases. Saturate ABI integers at int32 max and truncate offsets to words, while preserving count bounds and fixed 65-byte signature allocation. Before/after P96, 0x09 decoding failures return a zero word at the shape-derived charge; 0x0a decoder exceptions fail the frame executing the CALL, which an ancestor may catch. Keep the 4.7.1 duplicate-signer guard transaction-wide. Verify exact int64 permissions, owner fallback, constant/worker paths, nested storage/log rollback and Energy; Node/Chromium replay uses three networks and two StateManagers. This changes malformed-input outcomes and charging to match the fixed Java version.
- Add 184 real java-tron v4.8.2.3 reference cases for MODEXP before/after P96, P256VERIFY, CLZ and parent-frame rollback. Bind inputs/results to the fixed source, JDK image, Gradle, dependencies and collector hashes; repeated Java captures are identical. Replay across three TRON presets and Simple/cached-prefixed Merkle state in Node/Chromium. This validates the sampled precompile/VM behavior, including the MODEXP fork guard; wallet/resource envelopes and the rest of Osaka remain outside these captures.
- Accept explicit Proposal 99 for new-state full-slot storage, requiring `forkVersion >= 4.8.2.3`. Keep existing defaults and full-slot fallback unchanged. Capture 45 cases from the fixed Java RepositoryImpl/Storage and deployment VM, then replay logical values, VM outcomes and Energy across Simple/Merkle/cached/prefixed state. Record P99-off cross-transaction aliases and same-transaction rejection separately as unsupported differences. Java storage formats, roots, legacy rows and migration are not covered.
- Pin `@tvmjs/common@1.3.0`, `@tvmjs/binarytree@1.2.1` and `@tvmjs/statemanager@1.3.0` so the execution stack uses the same proof, token-registry and copy behavior as the client.
- Model java-tron's `OutOfTimeException`: deterministic protocol rejections fail the whole transaction from any call depth. `TVM.runCall()` reverts every frame and returns `TVMError` `OUT_OF_TIME` (`'CPU timeout'`) with java-tron's exact text in the new `TVMError.detail`, consuming the whole gas limit. `TronOutOfTimeError` is exported; `runCode()` still throws it.
- Apply the fork-gated java-tron guards within the supported scope, following `Common.forkVersion`: 0x0a validateMultiSign with the same signer under different signature bytes (4.7.1; earlier versions count the weight again), MODEXP with empty base and modulus and an exponent longer than 1024 bytes (4.8.1.1), and SELFDESTRUCT to a beneficiary already self-destructed in the transaction (4.8.2.2).
- Add `TVMRunCallOpts.contractHashFields` for top-level deployments whose `new_contract` carries a non-empty `code_hash` or `trx_hash`. From 4.8.2.2 the deployment fails as a whole where its code would be saved: after any outcome except REVERT, unless the code deposit is unaffordable, so it also replaces a failed constructor's error. Empty initcode goes through the same check; deployments without hash fields keep their zero Energy cost.
- Preserve earlier memory snapshots across later writes and retain trace information when dynamic opcode charging fails.
- Preserve exact int64 weights in 0x0a, including Java signed-long accumulation. Supply java-tron's owner fallback for existing bare accounts without inventing active/witness permissions. Newly created normal call recipients and SELFDESTRUCT beneficiaries receive owner/active defaults; new contract accounts remain bare. Requires `@tvmjs/util@1.3.0`; captured Java signature cases validate permission thresholds, weights and owner/active/witness lookup. Full wallet/resource-envelope validation remains pending.
- Restore TRON Proposal 89 compatibility instructions: BLOBHASH consumes an index and returns zero for 3 Energy; BLOBBASEFEE returns zero for 2 Energy. Both require explicit `activatedProposals: [89]` and remain invalid when disabled. Ethereum Blob context, transactions, EIPs and KZG support remain unavailable. Tests cover proposal isolation, stack/Energy boundaries and rollback; 64 real Java P89 cases now validate these paths and their P96 combinations.
- Gate the supported Osaka subset on Proposal 96: MODEXP uses the old complexity formula divided by 20 without a minimum when disabled, or TIP-7883 pricing with a 500 Energy minimum and 1024-byte argument cap when enabled. Match zero-modulus return lengths and the older whole-transaction exponent guard. Activate P256VERIFY at `0x100` for 6900 Energy and CLZ for 5 Energy when Proposal 96 is enabled; retain explicit CLZ selection. Real Java reference cases validate these paths and the 0x09/0x0a input checks. VOTEWITNESS/resource operations remain unsupported; the cases do not establish full Osaka compatibility.

## 1.2.0

- Fix SSTORE overcharging after a slot has been written to zero in the same transaction. Track storage presence through successful child calls and nested rollback, and reset it at public execution boundaries, matching java-tron's storage row cache.
- Add 71 externally measured java-tron reference vectors with the upstream commit, configuration and provenance hashes. Replay them in TVMJS Node/Browser tests across three TRON networks and both StateManagers without Java or Gradle dependencies.

### Tests

- Migrate retained execution and precompile tests to TRON configuration, including transaction-ID-based creation, 21-byte CREATE2 results, Energy costs, sender funding, nonce boundaries and transient-storage cleanup. Remove the temporary Ethereum-input type suppressions from TVM tests.
- Restore MODEXP vectors and direct P256/BLS helper tests; reject activation of inactive cryptographic capabilities and check their absence from the active precompile table. Validate BLS error results without swallowing failed assertions, and run the bundled Noble/MCL vectors in both Node and Browser.
- Retire the old Ethereum EOF execution runners and unregistered alternate-precompile integration tests. Preserve independent EOF parser coverage and explicit TRON rejection tests; the external Ethereum EOF conformance vectors are not executed.

### Breaking Changes

- Remove obsolete storage-pricing entries from exported `paramsTVM`: `netSstoreNoopGas`, `netSstoreInitGas`, `netSstoreCleanGas`, `netSstoreDirtyGas`, `netSstoreClearRefundGas`, `netSstoreResetRefundGas`, `netSstoreResetClearRefundGas`, `sstoreSentryEIP2200Gas`, `sstoreNoopEIP2200Gas`, `sstoreDirtyEIP2200Gas`, `sstoreInitEIP2200Gas`, `sstoreInitRefundEIP2200Gas`, `sstoreCleanEIP2200Gas`, `sstoreCleanRefundEIP2200Gas`, `sstoreClearRefundEIP2200Gas` and `coldsloadGas`. Remove the now-empty `1716` parameter group; preserve other members of shared groups and the TRON schedule.
- Remove the Frontier-only `CODESTORE_OUT_OF_GAS` error identifier and its internal result helper. Failed code deposits use `OUT_OF_GAS`, revert creation effects and return zero from internal CREATE/CREATE2.
- Remove EIP-170/EIP-3860 size checks and initcode word metering. Remove `allowUnlimitedContractSize` / `allowUnlimitedInitCodeSize` from TVM options and instance properties, rejecting old options before initialization. Remove `paramsTVM[607].maxCodeSize`, `paramsTVM[3860]` and the `CODESIZE_EXCEEDS_MAXIMUM` / `INITCODE_SIZE_VIOLATION` error identifiers. Preserve code deposit, memory expansion, CREATE2 hashing and failure rollback.
- Remove the EIP-7480 group from the exported `paramsTVM` dictionary, including `dataloadGas`, `dataloadnGas`, `datasizeGas` and `datacopyGas`. EOF parsing exports remain available.
- Remove EIP-7702 delegation lookup, its dedicated warm/BAL tracking, the support declaration and `DELEGATION_7702_FLAG`. Former delegation code fails as invalid bytecode; ordinary CALL/DELEGATECALL and rollback behavior remain unchanged.
- Remove the EIP-4788 support declaration and reject Beacon root fields in caller-supplied block contexts before state changes or execution locks.
- Remove BLOBHASH/BLOBBASEFEE, Blob execution/message/result fields and the Ethereum KZG precompile implementation. Reject removed execution options and retain TRON multi-sign at `0x0a` and Token opcodes at `0xd0`–`0xd3`.
- Replace Ethereum cold/warm access and storage refunds with the documented java-tron 4.8.2 Energy schedule. Align account access, SLOAD/SSTORE, CALL/CALLTOKEN, SELFDESTRUCT, EXP and memory/copy instruction costs.
- Accept only the TRON execution profile. Resolve shared opcode and precompile capabilities directly without Ethereum hardfork ordering or inherited consensus metadata.

### Fixes

- Charge the full gas cost of jump instructions before analyzing jump destinations, avoiding full code scans on calls with insufficient gas. Remove the obsolete jump-analysis trigger for MCOPY.
- Validate explicit EIPs against the same `tronExecutionProfile` used by Common, accepting its base groups as well as optional CLZ. Retired implementations are no longer listed as supported capabilities.
- Delete unused EIP-1283/EIP-2200 storage-metering modules and EIP-2929 storage/refund/BAL helpers. Retain the address-access helpers used by inactive EOF calls; verify fixed TRON Energy, zero refunds and failure rollback.
- Remove conflicting EOF data-instruction registrations and fees at `0xd0`–`0xd3`, preserving TRON Token opcode results, stack behavior and Energy costs. Retain independent EOF parsing and reject EOF activation through the TRON profile.
- Migrate CLZ and MCOPY regressions to TRON configuration, checking successful execution, final stack/memory and fixed Energy costs.
- Read and write TRC-10 balances by exact token ID in CALLTOKEN, TOKENBALANCE, message transfers and SELFDESTRUCT instead of converting IDs to `Number`, so adjacent IDs above `2^53 - 1` keep separate balances.
- Charge new-account Energy only for missing CALL/CALLTOKEN recipients with nonzero value. Keep existing empty accounts across transactions and avoid creating recipients on zero-value calls, preserving the execution account for explicit `runCall({ code })` overrides.
- Keep access reporting independent of warming and retain version-0 forwarding, checkpoint rollback and unused callee Energy handling.
- Add pinned source vectors and VM/TVM, storage, transfer, insufficient Energy and revert regressions.
- Remove unreachable Ethereum gas-forwarding branches and unused arguments from `maxCallGas`, preserving the current TRON version-0 forwarding rules and migrating the opcode regression tests.
- Remove redundant TRON hardfork guards from CREATE/CREATE2, transaction-wide nonces, SELFDESTRUCT gas and Proposal 96 checks while preserving their active execution rules.
- Limit the internal precompile registry to EIP capability checks and remove its unused hardfork declarations. Migrate availability tests to the three TRON networks and retain custom precompile override coverage.
- Preserve caller options and custom BN254 implementations during TVM creation.
- Migrate retained configuration examples and TRON regressions; retire examples requiring unsupported Ethereum profiles.

## 1.1.0

### Bug Fixes

- Make public `runCall()` failures exception-atomic across initialization, execution, and `afterMessage`: hook errors now revert caller nonce, balance, created accounts, journal, transient storage, and block-level access-list checkpoints, while ordinary TVM execution errors preserve the existing top-level nonce semantics
- Keep Journal checkpoint, commit, and revert bookkeeping aligned when the underlying StateManager operation rejects; retry transient rollback failures without leaking caller state or checkpoint depth
- Preserve EventEmitter registration order, `once()`, and custom listener-context semantics when awaiting hook callbacks, including listeners that throw
- Skip outer checkpoint revert when an inner checkpoint remains active after rollback retries, preserving StateManager stack alignment instead of reverting the wrong layer
- Restore the exact EIP-7928 block access-list snapshot for host hook failures while retaining read-preservation semantics for ordinary EVM frame reverts
- Align `CALLTOKEN` and `TOKENBALANCE` with java-tron by validating only the TRC-10 token ID range, allowing valid but unissued IDs to continue or return zero without requiring `StateManager.tokenIdExists()`
- Bound TRON signature precompile parsing by checking the 0x09/0x0a signature count before extraction and always extracting fixed 65-byte signatures, preventing caller-controlled ABI length words from driving oversized allocations
- Do not apply Ethereum EIP-170 runtime-size limits or EIP-3860 initcode limits and word metering to TRON chain profiles, independently of the selected hardfork; code-deposit energy and other deployment validation remain unchanged
- Serialize all public `runCall()` and `runCode()` executions on a TVM instance so shared transaction, block, state-manager, and journal context cannot be overwritten by overlapping calls; interpreter-driven recursive calls continue through the private entry point
- Validate a depth-0 TRON deployment's `rootTransactionId` before mutating the caller account, so invalid standalone calls cannot leak nonce changes
- Select Ethereum EIP-1014 or TRON CREATE2 address derivation by hardfork instead of applying TRON's `0x41` preimage globally
- Advance the shared TRON internal nonce for depth-0 `SELFDESTRUCT`, matching java-tron's unconditional `increaseNonce()` behavior
- Derive depth-0 TRON contract deployment addresses from the transaction ID and owner address instead of Ethereum's RLP sender/nonce formula; TRON deployments now require `rootTransactionId`
- Do not advance the shared TRON internal nonce when `CALLTOKEN` is rejected for insufficient token balance
- Align TRON `SELFDESTRUCT` new-account gas with java-tron: charge when the beneficiary does not exist regardless of transferred value, do not charge for an existing empty account, and preserve Ethereum EIP-161 behavior on pre-TRON hardforks
- Derive TRON internal CREATE addresses from the root transaction ID and transaction-wide internal nonce; preserve Ethereum CREATE behavior on Ethereum hardfork paths
- Advance the shared TRON internal nonce after CREATE/CREATE2 collisions and on every nested `SELFDESTRUCT` invocation
- Reject non-`Uint8Array` root transaction IDs instead of silently coercing them into invalid execution context
- Return the java-tron-compatible 21-byte TRON address representation from CREATE/CREATE2 stack results while keeping internal account addresses 20 bytes
- Revert the active message checkpoint when an unexpected execution error propagates after checkpoint creation, including a missing TRON `rootTransactionId` reached by internal CREATE; a depth-0 deployment missing the ID is rejected before any state mutation or checkpoint
- Reinitialize transaction-scoped metadata and execution collections for every top-level prebuilt `Message` call, including reused messages
- Honor `runCall({ message, skipBalance })` for top-level prebuilt messages; for caller-supplied messages `skipBalance` is scoped to `depth === 0` so it cannot relax balance checks for nested execution, while messages built by `runCall` keep the previous any-depth behavior
- Keep profiler timers balanced for top-level prebuilt messages and cancel partial profiling sessions when execution throws
- Initialize an independent transaction context for standalone prebuilt messages at `depth > 0` while preserving the outer context for interpreter-driven nested calls
- Align TRON version-0 call and create energy forwarding with java-tron (full available-energy forwarding), while preserving Ethereum EIP-150 forwarding
- Gate TIP-854 strict calldata-shape failures for `0x09` / `0x0a` on TRON Proposal 96 / Osaka and consume the complete forwarded gas on invalid input

### Features

- Add `rootTransactionId` execution context support and propagate the shared TRON internal nonce across nested CALL, CREATE, and CREATE2 operations
- **Compatibility notice:** Without an explicit `Common`, `createTVM()` now uses the execution-only `TronMainnet` configuration (chainId 728126428, hardfork `tron`). Pass `new Common({ chain: Mainnet })` for Ethereum Mainnet rules (chainId 1, currently hardfork `prague`). The legacy explicit `new Common({ chain: Mainnet, hardfork: 'tron' })` form is accepted and normalized to `TronMainnet`; new code should use `TronMainnet` directly

## 1.0.0

### Features

- **TRON support**: Add TRC-10 token transfer logic (`_reduceSenderTokenBalance`, `_addToTokenBalance`) to TVM message execution flow for both calls and contract creation; add TRON-specific error messages `CAN_NOT_TRANSFER_TRX_YOURSELF` and `CAN_NOT_TRANSFER_ASSET_YOURSELF`; add TRON precompiles (`fe-validate-multi-sign`, `ff-batch-validate-sign`, `dataWord`)
- **TRC-10 token transfer**: Integrate token balance reduction and addition into contract creation flow; add `tokenId`/`tokenValue` fields to `Message` type
- **TRON difficulty**: Update difficulty calculation for TRON consensus model
- **Custom Precompiles API**: Add `PrefixedHexString` support for custom precompile addresses, add `getPrecompile()` function, and export additional precompile types

### Bug Fixes

- Add insufficient token balance check in `_reduceSenderTokenBalance` to prevent underflow; throw `INSUFFICIENT_TOKEN_BALANCE` error
- Disable `KZG_POINT_EVALUATION` precompile (EIP-4844) — not supported by TRON
- Fix precompile address names: correct TRON RIPEMD160 address mapping and blake2f name lookup for address `20009`
- Always use mainnet address prefix (`0x41`) and hardcode `isMainnet` to `true` in precompile address resolution
- Disable EIP-7480 (EOF data section access) from supported EIPs list
- Remove duplicate imports introduced during merge conflict resolution

### Tests

- Rename EOF/EIP test files with underscore prefix to skip incompatible tests (`eip-5450`, `eof-header-validation`, `eof-runner`)

### Chores

- Rename package namespace from `@ethereumjs/tvm` to `@tvmjs/tvm`; update all internal imports
- Bump package version to `1.0.0`
- Lock all dependency versions by removing `^` and `~` prefixes
