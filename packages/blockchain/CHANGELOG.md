# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](http://keepachangelog.com/en/1.0.0/)
(modification: no type change headlines) and this project adheres to
[Semantic Versioning](http://semver.org/spec/v2.0.0.html).

## 1.3.0

- Resume block iteration from the updated cursor when a callback moves it or triggers a reorganization.

- Count callbacks that delete the current block (whether rewinding or stopping iteration) toward `maxBlocks` and the returned count, so the counter matches callback executions consistently.

- Preserve lock ownership across nested operations on multiple blockchain instances.
- Retain the signer state preceding the Clique history window and restore ancestor signers from the snapshot for that block hash.

- Pin `@tvmjs/common@1.3.0`, `@tvmjs/block@1.2.1` and `@tvmjs/mpt@1.0.3`. Publish after these dependencies and before projects selecting this blockchain version.
- Add explicit iterator lock contexts for callback mutations without AsyncLocalStorage, preserving mutual exclusion for external concurrent writes.
- Persist Clique snapshots by block hash and atomically update them with block imports and canonical rewinds. Restore votes after restart/reorg, initialize consensus once, and persist the canonical head when deleting blocks.
- Propagate ancestor header lookup errors in Clique recent-signer checks instead of failing open, serialize Clique consensus state updates under a consistent chain-before-consensus lock order so `setup()` and `putBlock()` cannot deadlock, and deduplicate concurrent consensus initialization calls.
- Serialize public hardfork checks with chain writes through `genesisInit()` to prevent deadlocks when a writer and a concurrent check initialize the same Clique adapter.

### Clique recovery behavior

- Initialization still accepts a chain whose genesis or head has not been loaded. Once a head exists, failure to reconstruct its verified snapshot rejects `createBlockchain()` or public `setup()` with `Cannot restore Clique head snapshot`; a rewind with no restorable ancestor rejects with `Cannot restore Clique ancestor snapshot`. Database errors continue to propagate. Recovery no longer silently falls back to incomplete voting state.

## 1.2.0

### Breaking Changes

- Remove Blob parent-header and block transaction accounting; preserve ordinary header validation and canonical-chain selection.
- Default to `TronMainnet` and require an explicit genesis block or network genesis metadata. Reject mismatched genesis chainIds and consensus validation without explicit network metadata.
- Support local execution block storage without an implicit Ethereum consensus implementation.

### Fixes

- Ignore redundant Clique authorizations of active signers and removals of inactive signers when applying voting majorities, preventing duplicate members and false `recently signed` errors after database reload.
- Update database caches only after a batch succeeds, so a failed block import cannot leave a cached parent that allows its child to be imported without a stored parent.
- Remove the London activation-block fee override. Validate fees against the parent's `calcNextBaseFee()` and retain normal gas-limit bounds, rejection behavior and canonical-head selection.
- Migrate Geth allocation examples and genesis regressions to explicitly supplied local TRON metadata after removal of the Geth execution constructor; preserve the allocation state root and custom consensus contracts.
- Choose the canonical head by block number when the Common has no consensus metadata: a higher block extends the head, while re-put or lower blocks are stored without moving it. TRON execution presets default block difficulty to zero, so the total-difficulty comparison alone left the head at genesis after the consensus guard was introduced.
- Require Clique epoch checkpoint signer lists to exactly match the active signer list, rejecting empty, truncated, extended, duplicated, and reordered checkpoints

### Tests

- Migrate Node and Browser suites to explicit TRON genesis configuration, including database reload, header/body progression, lookup, insertion, deletion and fork choice.
- Restore the skipped iterator reorg and shorter-chain/higher-total-difficulty regressions. Retain explicit Clique voting, checkpoint signer and snapshot rollback coverage without Ethereum Hardfork schedules.
- Fix exception assertions that could pass without throwing, and verify large Token IDs and actual signers when stored blocks are decoded.
- Migrate examples and declare their existing test-data/hash dependencies plus the transaction dependency used by block-body tests. External Ethereum blockchain vectors and Ethash proof verification remain outside the package suite.

### Chores

- Update internal `@tvmjs/*` dependencies for the coordinated TVMJS release

## 1.0.0

### Tests

- Update genesis `stateRoot` and block hash expectations to match TRON account model (includes `asset` and `activePermissions` fields in RLP encoding)
- Skip MuirGlacier-dependent tests in `iterator.spec.ts` and `reorg.spec.ts` (hardfork not supported)
- Comment out Ethash uncle validation test in `blockValidation.spec.ts` (depends on removed `@tvmjs/ethash`)

### Chores

- Remove `@tvmjs/ethash` dev dependency; remove `ethash` and `genesis` from TypeScript project references
- Rename package namespace from `@ethereumjs/blockchain` to `@tvmjs/blockchain`; update all internal imports to `@tvmjs/*`
- Bump package version to `1.0.0`
- Lock all dependency versions by removing `^` and `~` prefixes
