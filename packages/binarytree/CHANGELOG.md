# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](http://keepachangelog.com/en/1.0.0/)
(modification: no type change headlines) and this project adheres to
[Semantic Versioning](http://semver.org/spec/v2.0.0.html).

## 1.2.1

- Persist nodes and root hash before updating the in-memory root on direct writes and deletions, keeping the tree readable and retryable after storage failures.
- Commit the persistent root and its nodes in the same checkpoint batch.
- Restore the durable root before popping the outermost checkpoint so a failed root-metadata write leaves the checkpoint available for retry.

- Bind binary proofs to the authenticated tree root, child path and stem metadata; reject proofs whose stems, paths or depth contradict the authenticated traversal.
- Tighten binary node decoding to reject empty stem nodes, empty internal nodes, non-32-byte internal child hashes, and malformed node type or child path encodings.
- Restore checkpoint baselines and persisted roots when discarding speculative writes, and retain sufficient state to retry or revert failed commits.
- Publish before `@tvmjs/statemanager@1.3.0` and `@tvmjs/tvm@1.3.0`, which pin this version.

### Known Limitations

- Tree commitments do not encode the node type. A stem node and an internal node can hash to the same value, so `verifyBinaryProof()` can accept a substituted node as proof that an existing key is absent. Proof binding in this release does not remove this ambiguity. Do not rely on non-existence proofs from untrusted provers.
- A complete fix requires domain-separated node hashes, which changes every non-empty root. It is deferred until the commitment format and migration strategy are settled. TVMJS does not activate EIP-7864 for TRON execution; MPT-based state is unaffected.

## 1.2.0

### Bug Fixes

- Retain the final checkpoint and its pending changes until the database batch succeeds. Failed commits remain readable and can be retried or reverted to the previous root.
- Serialize `put()` and `del()` through node and root persistence so concurrent writes on one tree cannot lose successful updates. Share the lock with `commit()` and `revert()`, check checkpoint availability under the lock, and always release it on errors.
- Clear child references and update ancestor hashes when deleting a stem's last value, including nested branches, so deleted values cannot remain reachable
- Collapse branches left with a single stem after deletion, so the state root equals the root of a tree built from the remaining stems only
- Accept non-existence proofs that end at an internal node or at an empty root in `verifyBinaryProof()` instead of throwing a `TypeError`
- Persist the root after every `put()`/`del()` when `useRootPersistence` is enabled, and read the persisted root back with the key encoding used for writing
- Keep checkpoint reads and final batch commits coherent with the optional LRU cache so speculative puts and deletions cannot be masked by stale cached values

### Chores

- Update internal `@tvmjs/*` dependencies for the coordinated TVMJS release

## 1.0.0

### Chores

- Rename package namespace from `@ethereumjs/binarytree` to `@tvmjs/binarytree`; update all internal imports from `@ethereumjs/util` / `@ethereumjs/rlp` to `@tvmjs/util` / `@tvmjs/rlp`
- Bump package version to `1.0.0`
- Lock all dependency versions by removing `^` and `~` prefixes (`@noble/hashes`, `debug`, `@types/debug`)
