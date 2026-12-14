import {
  MerklePatriciaTrie,
  createMPTFromProof,
  createMerkleProof,
  updateMPTFromMerkleProof,
  verifyMPTWithMerkleProof,
} from '@tvmjs/mpt'
import { RLP } from '@tvmjs/rlp'
import {
  EthereumJSErrorWithoutCode,
  KECCAK256_NULL,
  KECCAK256_NULL_S,
  KECCAK256_RLP,
  KECCAK256_RLP_S,
  bigIntToHex,
  bytesToHex,
  createAccountFromRLP,
  createAddressFromString,
  equalsBytes,
  hexToBytes,
  setLengthLeft,
  unpadBytes,
} from '@tvmjs/util'

import { MerkleStateManager } from '../merkleStateManager.ts'

import type { Proof, StorageProof } from '@tvmjs/common'
import type { Address, PrefixedHexString } from '@tvmjs/util'
import type { MerkleStateManagerOpts } from '../index.ts'

/**
 * Get an EIP-1186 proof
 * @param address address to get proof of
 * @param storageSlots storage slots to get proof of
 */
export async function getMerkleStateProof(
  sm: MerkleStateManager,
  address: Address,
  storageSlots: Uint8Array[] = [],
): Promise<Proof> {
  await sm['flush']()
  const account = await sm.getAccount(address)
  if (!account) {
    const returnValue: Proof = {
      address: address.toString(),
      balance: '0x0',
      codeHash: KECCAK256_NULL_S,
      nonce: '0x0',
      storageHash: KECCAK256_RLP_S,
      accountProof: (await createMerkleProof(sm['_trie'], address.bytes)).map((p) => bytesToHex(p)),
      storageProof: [],
    }
    return returnValue
  }
  const accountProof: PrefixedHexString[] = (
    await createMerkleProof(sm['_trie'], address.bytes)
  ).map((p) => bytesToHex(p))
  const storageProof: StorageProof[] = []
  const storageTrie = sm['_getStorageTrie'](address, account)

  for (const storageKey of storageSlots) {
    const proof = (await createMerkleProof(storageTrie, storageKey)).map((p) => bytesToHex(p))
    const value = bytesToHex(await sm.getStorage(address, storageKey))
    const proofItem: StorageProof = {
      key: bytesToHex(storageKey),
      value: value === '0x' ? '0x0' : value, // Return '0x' values as '0x0' since this is a JSON RPC response
      proof,
    }
    storageProof.push(proofItem)
  }

  const returnValue: Proof = {
    address: address.toString(),
    balance: bigIntToHex(account.balance),
    codeHash: bytesToHex(account.codeHash),
    nonce: bigIntToHex(account.nonce),
    storageHash: bytesToHex(account.storageRoot),
    accountProof,
    storageProof,
  }
  return returnValue
}

/** Validate storage paths and values without writing to the target database or caches. */
async function verifyStorageProofs(
  trie: MerklePatriciaTrie,
  storageRoot: Uint8Array,
  proofs: StorageProof[],
): Promise<void> {
  for (const stProof of proofs) {
    const nodes = stProof.proof.map((value) => hexToBytes(value))
    const storageValue = setLengthLeft(hexToBytes(stProof.value), 32)
    const proofValue =
      nodes.length === 0 && equalsBytes(storageRoot, trie.EMPTY_TRIE_ROOT)
        ? null
        : await verifyMPTWithMerkleProof(trie, storageRoot, hexToBytes(stProof.key), nodes)
    const reportedValue = setLengthLeft(
      RLP.decode(proofValue ?? new Uint8Array(0)) as Uint8Array,
      32,
    )
    if (!equalsBytes(reportedValue, storageValue)) {
      throw EthereumJSErrorWithoutCode(
        `Reported trie value does not match storage, key: ${stProof.key}, reported: ${bytesToHex(
          reportedValue,
        )}, actual: ${bytesToHex(storageValue)}`,
      )
    }
  }
}

/**
 * Adds a storage proof to the state manager
 * @param storageProof The storage proof
 * @param storageHash The root hash of the storage trie
 * @param address The address
 * @param safe Verify the storage root against the authenticated account and validate all slots before importing
 */
export async function addMerkleStateStorageProof(
  sm: MerkleStateManager,
  storageProof: StorageProof[],
  storageHash: PrefixedHexString,
  address: Address,
  safe: boolean = false,
) {
  return sm['_withStateLock'](() =>
    addMerkleStateStorageProofUnlocked(sm, storageProof, storageHash, address, safe),
  )
}

async function addMerkleStateStorageProofUnlocked(
  sm: MerkleStateManager,
  storageProof: StorageProof[],
  storageHash: PrefixedHexString,
  address: Address,
  safe: boolean,
) {
  const storageRoot = hexToBytes(storageHash)
  if (safe) {
    const stateTrie = sm['_trie']
    // A missing node in a partial trie is not an authenticated absent account.
    // Read the trie directly so cached or pending accounts cannot authenticate proofs.
    const accountRLP = equalsBytes(stateTrie.root(), stateTrie.EMPTY_TRIE_ROOT)
      ? null
      : await stateTrie.get(address.bytes, true)
    const account = accountRLP === null ? undefined : createAccountFromRLP(accountRLP)
    if (!equalsBytes(storageRoot, account?.storageRoot ?? KECCAK256_RLP)) {
      throw EthereumJSErrorWithoutCode(
        'Invalid proof provided: storageHash does not match authenticated account storageRoot',
      )
    }
    if (account === undefined && storageProof.length > 0) {
      throw EthereumJSErrorWithoutCode(
        'Invalid proof provided: storage proof supplied for nonexistent account',
      )
    }
    await verifyStorageProofs(stateTrie, storageRoot, storageProof)
  }

  let importTrie: MerklePatriciaTrie
  if (safe) {
    const addressHash = sm['keccakFunction'](address.bytes)
    const keyPrefix = sm['_prefixStorageTrieKeys'] ? addressHash.slice(0, 7) : undefined
    // Import authenticated proof nodes via a detached view sharing the backing database
    // so live cached storage tries (e.g. dirty cleared or mutated accounts) are never rewound.
    importTrie = sm['_trie'].shallowCopy(false, {
      keyPrefix,
      useNodePruning: false,
      useRootPersistence: false,
    })
    importTrie.root(storageRoot)
    importTrie.flushCheckpoints()
  } else {
    importTrie = sm['_getStorageTrie'](address)
    importTrie.root(storageRoot)
  }
  for (let i = 0; i < storageProof.length; i++) {
    await updateMPTFromMerkleProof(
      importTrie,
      storageProof[i].proof.map((e) => hexToBytes(e)),
      // Safe imports have already authenticated every path before any writes.
      // Keep database key prefixes separate from the logical proof root.
      false,
    )
  }
  sm['_caches']?.storage?.invalidateCleanAddress(address)
  if (!safe && sm['_checkpointCount'] === 0) {
    sm.originalStorageCache.invalidateAddress(address)
  } else {
    // Preserve authoritative pre-transaction values cached in originalStorageCache.
    // Only upgrade placeholders that were cached while a partial trie lacked proof nodes.
    for (const key of sm.originalStorageCache.getProvisionalKeys(address)) {
      try {
        const raw = await importTrie.get(key, true)
        const decoded = RLP.decode(raw ?? new Uint8Array(0)) as Uint8Array
        sm.originalStorageCache.resolveProvisional(address, key, decoded)
      } catch (error) {
        if (!(error instanceof Error && error.message === 'Missing node in DB')) throw error
      }
    }
  }
  // Imported account paths can turn an earlier missing-node lookup into a
  // readable account at the same root. Keep caller-owned dirty cache writes.
  sm['_caches']?.account?.invalidateClean(address)
}

/**
 * Create a StateManager and initialize this with proof(s) gotten previously from getProof
 * This generates a (partial) StateManager where one can retrieve all items from the proof
 * @param proof Either a proof retrieved from `getProof`, or an array of those proofs
 * @param safe Validate account and storage proofs before importing any of the supplied items
 * @param opts a dictionary of StateManager opts
 * @returns A new MerkleStateManager with elements from the given proof included in its backing state trie
 * @remarks Without opts.trie, the first proof selects the state root; the caller must trust that root independently.
 */
export async function fromMerkleStateProof(
  proof: Proof | Proof[],
  safe: boolean = false,
  opts: MerkleStateManagerOpts = {},
): Promise<MerkleStateManager> {
  const proofs = Array.isArray(proof) ? proof : [proof]
  if (proofs.length === 0) return new MerkleStateManager(opts)

  const trie =
    opts.trie ??
    (await createMPTFromProof(
      proofs[0].accountProof.map((e) => hexToBytes(e)),
      { useKeyHashing: true, common: opts.common },
    ))
  const sm = new MerkleStateManager({ ...opts, trie })
  await addMerkleStateProofData(sm, proofs, safe)
  await sm.flush()
  return sm
}

/**
 * Add proof(s) into an already existing trie
 * @param proof The proof(s) retrieved from `getProof`
 * @param safe Validate the entire batch against the current trie root before importing any nodes.
 * Set to false to import nodes from different state roots without authentication.
 */
export async function addMerkleStateProofData(
  sm: MerkleStateManager,
  proof: Proof | Proof[],
  safe: boolean = false,
) {
  return sm['_withStateLock'](() => addMerkleStateProofDataUnlocked(sm, proof, safe))
}

async function addMerkleStateProofDataUnlocked(
  sm: MerkleStateManager,
  proof: Proof | Proof[],
  safe: boolean,
) {
  const proofs = Array.isArray(proof) ? proof : [proof]
  if (safe) {
    const trie = sm['_trie']
    const verifier = new MerkleStateManager({
      trie: new MerklePatriciaTrie({
        root: trie.root(),
        useKeyHashing: trie['_opts'].useKeyHashing,
        useKeyHashingFunction: trie['_opts'].useKeyHashingFunction,
        common: trie['_opts'].common,
      }),
    })
    for (const item of proofs) {
      // Use a separate database, including when the caller supplies opts.trie.
      await updateMPTFromMerkleProof(
        verifier['_trie'],
        item.accountProof.map((e) => hexToBytes(e)),
        true,
      )
      await verifyMerkleStateProof(verifier, item)
    }
  }
  for (const item of proofs) {
    const address = createAddressFromString(item.address)
    await updateMPTFromMerkleProof(
      sm['_trie'],
      item.accountProof.map((e) => hexToBytes(e)),
    )
    sm['_caches']?.account?.invalidateClean(address)
    await addMerkleStateStorageProofUnlocked(sm, item.storageProof, item.storageHash, address, safe)
  }
}

/**
 * Verify an EIP-1186 proof. Throws if proof is invalid, otherwise returns true.
 * @param proof the proof to prove
 */
export async function verifyMerkleStateProof(
  sm: MerkleStateManager,
  proof: Proof,
): Promise<boolean> {
  const address = createAddressFromString(proof.address)
  const key = address.bytes
  const accountProof = proof.accountProof.map((rlpString: PrefixedHexString) =>
    hexToBytes(rlpString),
  )

  const stateRoot = await sm.getStateRoot()
  const value =
    accountProof.length === 0 && equalsBytes(stateRoot, sm['_trie'].EMPTY_TRIE_ROOT)
      ? null
      : await verifyMPTWithMerkleProof(sm['_trie'], stateRoot, key, accountProof)
  let authenticatedAccount: ReturnType<typeof createAccountFromRLP> | undefined

  if (value === null) {
    // Verify that the account is empty in the proof.
    const emptyBytes = new Uint8Array(0)
    const notEmptyErrorMsg = 'Invalid proof provided: account is not empty'
    const nonce = unpadBytes(hexToBytes(proof.nonce))
    if (!equalsBytes(nonce, emptyBytes)) {
      throw EthereumJSErrorWithoutCode(`${notEmptyErrorMsg} (nonce is not zero)`)
    }
    const balance = unpadBytes(hexToBytes(proof.balance))
    if (!equalsBytes(balance, emptyBytes)) {
      throw EthereumJSErrorWithoutCode(`${notEmptyErrorMsg} (balance is not zero)`)
    }
    const storageHash = hexToBytes(proof.storageHash)
    if (!equalsBytes(storageHash, KECCAK256_RLP)) {
      throw EthereumJSErrorWithoutCode(
        `${notEmptyErrorMsg} (storageHash does not equal KECCAK256_RLP)`,
      )
    }
    const codeHash = hexToBytes(proof.codeHash)
    if (!equalsBytes(codeHash, KECCAK256_NULL)) {
      throw EthereumJSErrorWithoutCode(
        `${notEmptyErrorMsg} (codeHash does not equal KECCAK256_NULL)`,
      )
    }
    if (proof.storageProof.length > 0) {
      throw EthereumJSErrorWithoutCode(
        'Invalid proof provided: storage proof supplied for nonexistent account',
      )
    }
  } else {
    authenticatedAccount = createAccountFromRLP(value)
    const { nonce, balance, storageRoot, codeHash } = authenticatedAccount
    const invalidErrorMsg = 'Invalid proof provided:'
    if (nonce !== BigInt(proof.nonce)) {
      throw EthereumJSErrorWithoutCode(`${invalidErrorMsg} nonce does not match`)
    }
    if (balance !== BigInt(proof.balance)) {
      throw EthereumJSErrorWithoutCode(`${invalidErrorMsg} balance does not match`)
    }
    if (!equalsBytes(storageRoot, hexToBytes(proof.storageHash))) {
      throw EthereumJSErrorWithoutCode(`${invalidErrorMsg} storageHash does not match`)
    }
    if (!equalsBytes(codeHash, hexToBytes(proof.codeHash))) {
      throw EthereumJSErrorWithoutCode(`${invalidErrorMsg} codeHash does not match`)
    }
  }

  if (authenticatedAccount !== undefined) {
    await verifyStorageProofs(sm['_trie'], authenticatedAccount.storageRoot, proof.storageProof)
  }
  return true
}
