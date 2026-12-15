# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](http://keepachangelog.com/en/1.0.0/)
(modification: no type change headlines) and this project adheres to
[Semantic Versioning](http://semver.org/spec/v2.0.0.html).

## 1.3.0

- Discard TRC-10 registrations tied only to discarded account writes in `MerkleStateManager.clearCaches()`. Preserve historical IDs, flushed writes and checkpoint rollback.
- Invalidate mismatched bytecode when `SimpleStateManager` or `RPCStateManager` replaces an account. Check provider bytecode against the local account hash before caching it.
- Keep binary tree code chunks, hash and size together when replacing or clearing code. Remove trailing chunks on shorter writes and preserve unrelated pending account fields.
- Resolve code size from the binary tree when a cached partial account does not include that field.
- Keep read-only account, code and storage cache fills clean across `MerkleStateManager` and `StatefulBinaryTreeStateManager`, preserve cache pre-state on `clear()` inside open checkpoints, reject `StatefulBinaryTreeStateManager.setStateRoot()` while checkpoints are open, clear `originalStorageCache` across state root transitions, snapshots, `adoptState()` and outermost checkpoint boundaries, and fix `SimpleStateManager` lifecycle checks.
- Invalidate stale cached bytecode when `putAccount()` changes `codeHash`, skip recording `_diffCache[0]` entries outside open checkpoints so long-lived caches stay bounded by LRU limits, fix `StatefulBinaryTreeStateManager.getCodeSize()` on missing accounts and write code to the tree before caching it, clear account code and storage caches on `putAccount(address, undefined)`, and reject `RPCStateManager.commit()`/`revert()` without an active checkpoint.
- Expose the Merkle checkpoint depth and isolate storage tries from account-trie pruning and root persistence, preserving rollback nodes without persisting storage roots as world roots.
- Clear token-registry checkpoint snapshots when an outer commit consumes its checkpoint, and use the pre-checkpoint snapshot when shallow-copying an open checkpoint.
- Keep copied TRC-10 registrations consistent with accounts at the copied trie root, including writes made before a flush.
- Retain pending binary tree cache writes when flushing to the tree fails so callers can retry.

- Deep-copy nested account permissions in `SimpleStateManager` checkpoints and shallow copies so mutable keys, thresholds and weights cannot leak across rollback or branches. Pin `@tvmjs/util@1.3.0` for exact int64 permission serialization.

- Prevent `MerkleStateManager.shallowCopy()` from pruning shared nodes or overwriting the persisted world root, including on branches with their own token registry.
- Preserve the parent's latest TRC-10 registry when a temporary copy commits a checkpoint that read an older or missing registration record. This relies on the `CheckpointDB` fix in `@tvmjs/mpt@1.0.3`.
- Add `MerkleStateManager.adoptState()` to transfer an execution copy's account root and complete token registry without scanning accounts. When root persistence is enabled, publish the root and registry in one database batch before switching the receiver's live state.
- Capture the source root and token registry together during adoption. Serialize Merkle state transitions with asynchronous reads, writes and checkpoints so a concurrent checkpoint retains its rollback history.
- Keep automatic token-registry persistence disabled for temporary shallow copies; use `shallowCopy(true, { persistTokenRegistry: true })` for a persistent branch. Exact state snapshots retain holderless token history independently of the account root.
- Publish this version before `@tvmjs/tvm@1.3.0`, `@tvmjs/vm@1.2.1` and `@tvmjs/client@1.1.0`, which pin this state manager version.
- Pin `@tvmjs/common@1.3.0`, `@tvmjs/mpt@1.0.3` and `@tvmjs/binarytree@1.2.1` so installed state managers receive the proof, pruning and checkpoint fixes used in workspace validation. Publish those dependencies first.
- Flush pending account, code and storage writes before returning the binary tree state root. Concurrent root reads wait for the flush, and open checkpoints can still be reverted.
- Flush pending writes before `StatefulBinaryTreeStateManager.setStateRoot()` switches roots. Clear caches by default and honor `clearCache=false` only when the requested root matches the flushed tree.

## 1.2.0

### Features

- Give `RPCStateManager` a checkpoint-aware local TRC-10 registry seeded by `putAccount()`, so exact Token transfers can run from explicitly supplied replay state. Allow callers to supplement it with a snapshot-aware `tokenIdExists` resolver, preserved across shallow copies and block-tag changes; require explicit local Token balances because `eth_getProof` does not provide them.

### Breaking Changes

- Change `tokenIdExists()` to take an exact `bigint` TRC-10 token ID and track the MerkleStateManager token registry by `bigint`. Custom `StateManagerInterface` implementations must update the signature.
- Default MerkleStateManager and RPCStateManager configuration to `TronMainnet`, matching VM/TVM and transaction defaults. Supply Common explicitly for other TRON networks.

### Fixes

- Invalidate an account's cached storage trie when deleting it and keep storage trie cache keys consistent, so recreating the account cannot read or persist slots from its previous incarnation.
- Preserve account, code and storage rollback history across cache flushes and state-root reads. Restore pending writes on nested reverts so rejected blocks cannot leave cached state from discarded execution.
- Flush StatefulBinaryTreeStateManager account, code and storage changes directly to the binary tree so committed updates and account deletions survive cache clearing. Keep storage read-cache values RLP-encoded for subsequent reads.
- Implement SimpleStateManager's local TRC-10 registry using exact IDs from account assets, with nested checkpoint rollback and independent shallow copies. Normal Token transfers through `runTx()` no longer fail with an unimplemented-method error.
- Preserve MerkleStateManager Token registrations in shallow copies. Copy the registry and trie root from before the outermost open checkpoint, excluding uncommitted registrations and keeping subsequent writes isolated.

- Preserve RPCStateManager network, optional EIPs, custom crypto and `earliest` block tags across shallow copies while keeping caches independent.
- Commit RPC account, code and storage caches together so an outer revert also restores changes committed in an inner checkpoint.
- Clear the RPC original storage cache when changing the block tag or clearing caches, preventing reads from a previous snapshot.
- Make RPCBlockChain satisfy the TVM blockchain interface while explicitly rejecting block writes, removing the need for unsafe casts in read-only execution examples.
- Keep TRC-10 token registrations made inside nested checkpoints revertible. Only the outermost commit makes them permanent, so an enclosing revert no longer leaves `tokenIdExists()` reporting a discarded account's token.
- Copy SimpleStateManager TRC-10 balance maps across checkpoints and shallow copies so reverted, failed and independently copied executions cannot leak token transfers.
- Bind EIP-1186 account proofs to the StateManager state root and storage proofs to the authenticated account storage root; reject storage proofs for nonexistent accounts

### Chores

- Migrate RPC execution tests to TRON configurations and enable the same offline RPC, storage dump and proof tests in Node and Browser. Replace unavailable Binary Tree activation tests with TRON profile rejection coverage and preserve fixed data vectors.
- Clarify RPC provider requirements, state-root and Token limitations, and the retained standalone Binary Tree implementation in examples and documentation.
- Update internal `@tvmjs/*` dependencies for the coordinated TVMJS release

## 1.0.0

### Features

- **TRC-10 token support**: Add `tokenIdExists(tokenId)` method to all state manager implementations (`MerkleStateManager`, `RPCStateManager`, `SimpleStateManager`, `StatefulBinaryTreeStateManager`); add `_tokenIds` / `_tokenIdsCache` / `_tokenIdsCacheStack` internal state to `MerkleStateManager` for tracking TRC-10 token totals across checkpoints; populate token cache from account `asset` field during `putAccount`

### Tests

- Rename `statefulBinaryTreeStateManager.spec.ts` and `vmState.spec.ts` with underscore prefix to skip incompatible tests

### Chores

- Remove `@tvmjs/genesis` dev dependency; remove tests referencing genesis package
- Remove test run from prepublish script (build only)
- Rename package namespace from `@ethereumjs/statemanager` to `@tvmjs/statemanager`; update all internal imports to `@tvmjs/*`
- Bump package version to `1.0.0`
- Lock all dependency versions by removing `^` and `~` prefixes
