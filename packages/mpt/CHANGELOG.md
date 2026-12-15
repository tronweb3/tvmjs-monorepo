# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](http://keepachangelog.com/en/1.0.0/)
(modification: no type change headlines) and this project adheres to
[Semantic Versioning](http://semver.org/spec/v2.0.0.html).

## 1.0.3

- Keep `CheckpointDB.get()` results out of checkpoint writes so commits cannot delete or overwrite shared keys updated after a read. Skip empty checkpoint batches.
- Recheck checkpoint availability under the trie lock so competing `commit()` and `revert()` calls fail cleanly after another operation consumes the final checkpoint.
- Allow `persistRoot(root)` to persist a candidate root without changing the live trie. The no-argument form still persists the current root.
- Apply the target `useNodePruning` option during `shallowCopy()` so non-pruning copies do not clone or grow DAG tracking sets and newly pruned copies rebuild tracking safely on revert.
- Fix inline node handling in `asyncWalk` traversal and preserve shared pruning references across reopened roots.
- Propagate MPT walk lookup and callback failures; keep sparse-proof traversal tolerant only of missing descendants.
- Allow `TrieShallowCopyOpts` to override node pruning and root persistence for an individual shallow copy.
- Verify and restore proof roots when the trie database uses a key prefix.

- Preserve a shared extension when an insertion splits one of its paths in a pruned trie.

- Preserve shared leaves when deletion collapses a branch in a pruned trie.
- Keep the caller's `createMPT()` options unchanged when restoring a persisted root so reopening with the same options loads the latest root.
- Return `null` from `verifyMPTWithMerkleProof()` for an empty proof against the trusted empty trie root.
- Treat zero-valued genesis storage slots as absent when deriving the state root, matching VM initialization. Existing custom chains whose final genesis allocations include explicit zeros may see a genesis hash mismatch when reopening their database with the same allocations.
- Preserve branch values and prefixed database keys when deleting nodes; authenticate range-proof boundaries without accepting a different trie root.
- Detect range-proof branch fork points by nibble divergence rather than child hash equality, and reject empty key lists or out-of-bounds keys in two-edge range proofs.
- Restore the outermost checkpoint root when discarding checkpoints or calling `shallowCopy(false)`. Retain rollback information after failed writes and keep persisted roots aligned with committed nodes.
- Preserve shared nodes during pruning, rebuild tracking for existing roots and changed prefixes, and maintain checkpoint deltas without cloning the full graph on every checkpoint.
- Publish before `@tvmjs/block@1.2.1`, `@tvmjs/blockchain@1.3.0`, `@tvmjs/statemanager@1.3.0` and `@tvmjs/vm@1.2.1`; each pins `@tvmjs/mpt@1.0.3`.

## 1.0.2

### Bug Fixes

- Retain the final checkpoint and its pending changes until the database batch succeeds. Failed commits remain readable and can be retried or reverted to the previous root.
- Reject non-empty `put()` writes when a referenced node on the target path is missing, preserving the state root and database instead of writing the new value into an ancestor branch.
- Release the trie write lock when `put()`, `del()`, `commit()` or `revert()` throws, so later mutations can proceed after recovery. Publish this fix in `1.0.2`; the already published `1.0.1` does not contain it.
- Reject an empty Merkle proof when root verification is requested for a non-empty trie. This validation is included in `1.0.2` and is absent from the published `1.0.1`.
- Keep checkpoint reads and final batch commits coherent with the optional LRU cache so speculative puts and deletions cannot be masked by stale cached values

### Documentation

- Clarify that `verifyMerkleProof()` checks proof self-consistency against the proof-derived root and that callers authenticating against a trusted root must use `verifyMPTWithMerkleProof()`

### Chores

- Update internal `@tvmjs/*` dependencies for the coordinated TVMJS release

## 1.0.0

### Tests

- Rename `genesisState.spec.ts` to `_genesisState.spec.ts` to skip incompatible genesis state test
- Remove `@tvmjs/genesis` dev dependency; comment out mainnet genesis stateRoot test that depended on it

### Chores

- Rename package namespace from `@ethereumjs/mpt` to `@tvmjs/mpt`; update all internal imports to `@tvmjs/*`
- Bump package version to `1.0.0`
- Lock all dependency versions by removing `^` and `~` prefixes
