# @tvmjs/binarytree `1.2.1` (EXPERIMENTAL)

| Implementation of Binary Trees as specified in [EIP-7864](https://eips.ethereum.org/EIPS/eip-7864). Part of the [TVMJS](https://github.com/tronweb3/tvmjs-monorepo) project, forked from [EthereumJS](https://github.com/ethereumjs/ethereumjs-monorepo). |
| --- |

> Binary Trees are a novel cryptographic data structure proposed for use in Ethereum to optimize state storage and proof verification. Unlike Merkle Patricia Tries, Binary Trees use a strict binary branching structure, allowing smaller proof sizes. By reducing storage overhead and improving proof efficiency, Binary Trees aim to enhance Ethereum’s scalability while maintaining robust security guarantees.

**Note:** This library is in an **experimental** stage and should not be used in production!

## Table of Contents

- [Installation](#installation)
- [Known Limitations](#known-limitations)
- [Upstream](#upstream)
- [License](#license)

## Installation

To obtain the latest version, simply install the project using `npm`:

```shell
npm install @tvmjs/binarytree
```

## Known Limitations

- **Non-existence proofs are not reliable against untrusted provers.** Node hashes do not commit to the node type, so a stem node can be replaced by an internal node with the same hash. `verifyBinaryProof()` may then report an existing key as absent. Existence proofs bind to the authenticated stem and traversal path.
- **The root format may change.** Removing this ambiguity requires domain-separated hashing, which changes all non-empty roots. Persisted roots from this version may not be readable as-is after that change.
- TVMJS does not activate EIP-7864 for TRON execution. This package is used only when you construct binary-tree state directly; MPT-based state is unaffected.

## Upstream

This package is part of the [TVMJS](https://github.com/tronweb3/tvmjs-monorepo) project, a TypeScript implementation of the TRON Virtual Machine (TVM) forked from the [EthereumJS](https://github.com/ethereumjs/ethereumjs-monorepo) monorepo. We gratefully acknowledge the EthereumJS team for building and maintaining the original implementation.

For development information, see the [developer docs](../../DEVELOPER.md) and our [code of conduct](../../CODE_OF_CONDUCT.md).
## License

[MIT](https://opensource.org/licenses/MIT)

This package is derived from the original [@ethereumjs](https://github.com/ethereumjs/ethereumjs-monorepo) implementation, licensed under MPL-2.0. All original source files retain their MPL-2.0 license.

