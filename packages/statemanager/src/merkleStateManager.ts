import { keccak_256 } from '@noble/hashes/sha3.js'
import { Common, TronMainnet } from '@tvmjs/common'
import { BranchMPTNode, LeafMPTNode, MerklePatriciaTrie } from '@tvmjs/mpt'
import { RLP } from '@tvmjs/rlp'
import {
  Account,
  BIGINT_0,
  EthereumJSErrorWithoutCode,
  KECCAK256_NULL,
  Lock,
  bigIntToUnpaddedBytes,
  bytesToBigInt,
  bytesToHex,
  bytesToUnprefixedHex,
  concatBytes,
  createAccount,
  createAccountFromRLP,
  createAddressFromString,
  equalsBytes,
  hexToBytes,
  isDebugEnabled,
  randomBytes,
  short,
  toBytes,
  tokenIdFromKey,
  unpadBytes,
  unprefixedHexToBytes,
  utf8ToBytes,
} from '@tvmjs/util'
import debugDefault from 'debug'

import { OriginalStorageCache } from './cache/index.ts'
import type { Caches, MerkleStateManagerOpts, MerkleStateSnapshot } from './index.ts'
import { modifyAccountFields } from './util.ts'

import type { AccountFields, StateManagerInterface, StorageDump, StorageRange } from '@tvmjs/common'
import type { Address, DB } from '@tvmjs/util'
import type { Debugger } from 'debug'

/**
 * Prefix to distinguish between a contract deployed with code `0x80`
 * and `RLP([])` (also having the value `0x80`).
 *
 * Otherwise the creation of the code hash for the `0x80` contract
 * will be the same as the hash of the empty trie which leads to
 * misbehaviour in the underlying trie library.
 */
export const CODEHASH_PREFIX = utf8ToBytes('c')

/**
 * Prefix to store and lookup persisted token registry snapshots by state root.
 */
export const TOKEN_REGISTRY_PREFIX = utf8ToBytes('t')
const TOKEN_SNAPSHOT_PREFIX = utf8ToBytes('token-snapshot:')
const TOKEN_NAMESPACE_PREFIX = utf8ToBytes('token-namespace:')

type TokenDelta = { cached: bigint | undefined; pending: bigint | undefined }

/**
 * Default StateManager implementation for the VM.
 *
 * The state manager abstracts from the underlying data store
 * by providing higher level access to accounts, contract code
 * and storage slots.
 *
 * The default state manager implementation uses a
 * `@tvmjs/mpt` trie as a data backend.
 *
 * Note that there is a `SimpleStateManager` dependency-free state
 * manager implementation available shipped with the `@tvmjs/statemanager`
 * package which might be an alternative to this implementation
 * for many basic use cases.
 */
export class MerkleStateManager implements StateManagerInterface {
  private static _nextLockOrderId = 0

  protected _debug: Debugger
  protected _caches?: Caches

  originalStorageCache: OriginalStorageCache

  protected _trie: MerklePatriciaTrie
  protected _storageTries: { [key: string]: MerklePatriciaTrie }

  protected readonly _prefixCodeHashes: boolean
  protected readonly _prefixStorageTrieKeys: boolean

  // _tokenIds only update once. Keys are exact TRC-10 token IDs.
  protected _tokenIds: Map<bigint, bigint>
  protected _tokenIdsCache: Map<bigint, bigint>
  // Only registrations from unflushed account writes can be discarded by clearCaches().
  private readonly _pendingTokenIds = new Map<bigint, bigint>()
  protected _tokenIdsCacheDeltaStack: Map<bigint, TokenDelta>[]
  protected _preCheckpointTokenIdsCache?: Map<bigint, bigint>
  protected _tokenIdsByRoot: Map<string, Map<bigint, bigint>>
  protected _tokenIdsIsComplete: boolean
  protected _tokenIdsIsCompleteStack: boolean[]
  protected readonly _maxTokenRootsCacheSize = 32
  protected readonly _tokenRegistryNamespace: Uint8Array
  private readonly _persistTokenRegistry: boolean
  protected _tokenRegistryParentNamespaces: Uint8Array[] = []
  private _tokenRegistryNamespacePersisted = false
  private _encodedTokenIds?: Uint8Array
  private _encodedTokenRoot?: Uint8Array
  private _tokenBlobPersisted = false
  private _persistedTokenRoot?: Uint8Array

  public readonly common: Common

  protected _checkpointCount: number

  // Reads can populate caches and register tokens. Keep them and writes on the
  // same queue as root changes. Internal calls already holding the lock use the
  // private helpers directly because Lock is not reentrant.
  private readonly _stateLock = new Lock()
  private readonly _stateLockOrderId = MerkleStateManager._nextLockOrderId++

  private async _withStateLock<T>(work: () => Promise<T>): Promise<T> {
    await this._stateLock.acquire()
    try {
      return await work()
    } finally {
      this._stateLock.release()
    }
  }

  get checkpointDepth(): number {
    return this._checkpointCount
  }

  private keccakFunction: Function

  /**
   * StateManager is run in DEBUG mode (default: false)
   * Taken from DEBUG environment variable
   *
   * Safeguards on debug() calls are added for
   * performance reasons to avoid string literal evaluation
   * @hidden
   */
  protected readonly DEBUG: boolean = false

  /**
   * Instantiate the StateManager interface.
   */
  constructor(opts: MerkleStateManagerOpts = {}) {
    // Skip DEBUG calls unless 'tvmjs' included in environmental DEBUG variables
    this.DEBUG = isDebugEnabled('tvmjs')

    this._debug = debugDefault('statemanager:merkle')

    this.common = opts.common ?? new Common({ chain: TronMainnet })

    this._checkpointCount = 0

    this._trie = opts.trie ?? new MerklePatriciaTrie({ useKeyHashing: true, common: this.common })
    this._storageTries = {}

    this.keccakFunction = opts.common?.customCrypto.keccak256 ?? keccak_256

    this.originalStorageCache = new OriginalStorageCache(this._getOriginalStorage.bind(this))

    this._prefixCodeHashes = opts.prefixCodeHashes ?? true
    this._prefixStorageTrieKeys = opts.prefixStorageTrieKeys ?? false

    this._caches = opts.caches

    this._persistTokenRegistry = opts.persistTokenRegistry ?? !opts.isReplica
    this._tokenRegistryNamespace =
      opts.tokenRegistryNamespace?.slice() ??
      (opts.isReplica && this._persistTokenRegistry ? randomBytes(32) : new Uint8Array())
    if (this._tokenRegistryNamespace.length !== 0 && this._tokenRegistryNamespace.length !== 32) {
      throw EthereumJSErrorWithoutCode('Token registry namespace must be empty or 32 bytes')
    }

    this._tokenIds = new Map()
    this._tokenIdsCache = new Map()
    this._tokenIdsCacheDeltaStack = []
    this._preCheckpointTokenIdsCache = undefined
    this._tokenIdsByRoot = new Map()
    this._tokenIdsIsComplete = false
    this._tokenIdsIsCompleteStack = []
  }

  /**
   * Gets the account associated with `address` or `undefined` if account does not exist
   * @param address - Address of the `account` to get
   */
  getAccount(address: Address): Promise<Account | undefined> {
    return this._withStateLock(() => this._getAccount(address))
  }

  private async _readAccount(
    address: Address,
  ): Promise<{ account: Account | undefined; missingNode: boolean }> {
    const elem = this._caches?.account?.get(address)
    if (elem !== undefined) {
      // Cached writes already registered their IDs. Reading one must not turn
      // its pending registrations into evidence of a trie entry.
      return {
        account: elem.accountRLP !== undefined ? createAccountFromRLP(elem.accountRLP) : undefined,
        missingNode: false,
      }
    }

    let rlp: Uint8Array | null
    let missingNode = false
    try {
      rlp = await this._trie.get(address.bytes, true)
    } catch (error) {
      if (!(error instanceof Error && error.message === 'Missing node in DB')) throw error
      rlp = null
      missingNode = true
    }
    const account = rlp !== null ? createAccountFromRLP(rlp) : undefined
    if (this.DEBUG) {
      this._debug(`Get account ${address} from DB (${account ? 'exists' : 'non-existent'})`)
    }
    // Do not cache missing-node lookups as authoritative absent accounts in partial tries.
    if (!missingNode) {
      this._caches?.account?.put(address, account, false, false)
    }
    if (account !== undefined) {
      this._registerAccountTokens(account)
    }
    return { account, missingNode }
  }

  private async _getAccount(address: Address): Promise<Account | undefined> {
    return (await this._readAccount(address)).account
  }

  private _saveTokenDelta(tokenId: bigint) {
    const delta = this._tokenIdsCacheDeltaStack.at(-1)
    if (delta !== undefined && !delta.has(tokenId)) {
      delta.set(tokenId, {
        cached: this._tokenIdsCache.get(tokenId),
        pending: this._pendingTokenIds.get(tokenId),
      })
    }
  }

  private _setTokenIdsCache(tokenId: bigint, value: bigint) {
    this._saveTokenDelta(tokenId)
    this._tokenIdsCache.set(tokenId, value)
  }

  private _registerAccountTokens(account: Account) {
    for (const [key, value] of Object.entries(account.asset)) {
      const tokenId = tokenIdFromKey(key)
      if (!this._tokenIds.has(tokenId) && !this._tokenIdsCache.has(tokenId)) {
        if (this._checkpointCount > 0) {
          this._setTokenIdsCache(tokenId, value)
        } else {
          this._tokenIds.set(tokenId, value)
          this._invalidateTokenRegistryEncoding()
        }
      }
    }
  }

  /**
   * Saves an account into state under the provided `address`.
   * @param address - Address under which to store `account`
   * @param account - The account to store or undefined if to be deleted
   */
  putAccount(address: Address, account: Account | undefined): Promise<void> {
    return this._withStateLock(() => this._putAccount(address, account))
  }

  private async _putAccount(address: Address, account: Account | undefined): Promise<void> {
    if (this.DEBUG) {
      this._debug(
        `Save account address=${address} nonce=${account?.nonce} balance=${
          account?.balance
        } contract=${account && account.isContract() ? 'yes' : 'no'} empty=${
          account && account.isEmpty() ? 'yes' : 'no'
        }`,
      )
    }
    const storageTrieKey = bytesToUnprefixedHex(this.keccakFunction(address.bytes))
    const cachedStorageTrie = this._storageTries[storageTrieKey]
    // Storage writes advance the cached trie before saving the account. When
    // only slot values survive a revert or LRU eviction, compare the saved
    // account instead. Avoid an account lookup on the normal storage-write path.
    const previousStorageRoot =
      cachedStorageTrie?.root() ??
      (account !== undefined && this._caches?.storage?.dump(address)?.size
        ? (await this._getAccount(address))?.storageRoot
        : undefined)
    const storageRootChanged =
      account === undefined ||
      (previousStorageRoot !== undefined && !equalsBytes(previousStorageRoot, account.storageRoot))

    if (this._caches?.account === undefined) {
      if (!this._tokenIdsIsComplete) {
        await this._ensureTokenRegistryComplete()
      }
      const trie = this._trie
      if (account !== undefined) {
        await trie.put(address.bytes, account.serialize())
      } else {
        await trie.del(address.bytes)
      }
    } else {
      if (account !== undefined) {
        this._caches.account?.put(address, account)
      } else {
        this._caches.account?.del(address)
      }
    }

    // Invalidate only after the account save succeeds, preserving pending slots
    // on failure and their checkpoint history on a subsequent revert.
    if (storageRootChanged) {
      delete this._storageTries[storageTrieKey]
      this._caches?.storage?.clearStorage(address)
    }
    if (account === undefined) {
      this._caches?.code?.del(address)
    } else if (this._caches?.code !== undefined) {
      const cachedCode = this._caches.code.peek(address)
      if (cachedCode !== undefined) {
        const cachedCodeHash =
          cachedCode.code !== undefined ? this.keccakFunction(cachedCode.code) : KECCAK256_NULL
        if (!equalsBytes(cachedCodeHash, account.codeHash)) {
          this._caches.code.invalidate(address)
        }
      }
    }

    // Only publish token registrations after the account write itself has
    // succeeded. A failed serialization/trie/cache write must not leave a
    // token visible in the pending registry.
    if (account !== undefined) {
      for (const [key, value] of Object.entries(account.asset)) {
        const tokenId = tokenIdFromKey(key)
        if (this._tokenIds.has(tokenId) || this._tokenIdsCache.has(tokenId)) continue
        if (this._caches?.account === undefined) {
          this._setTokenIdsCache(tokenId, value)
        } else {
          this._saveTokenDelta(tokenId)
          const total = this._pendingTokenIds.get(tokenId) ?? BIGINT_0
          this._pendingTokenIds.set(tokenId, value + total)
        }
      }
    }
  }

  /**
   * Gets the account associated with `address`, modifies the given account
   * fields, then saves the account into state. Account fields can include
   * `nonce`, `balance`, `storageRoot`, and `codeHash`.
   * @param address - Address of the account to modify
   * @param accountFields - Object containing account fields and values to modify
   */
  modifyAccountFields(address: Address, accountFields: AccountFields): Promise<void> {
    return this._withStateLock(() =>
      modifyAccountFields(
        { getAccount: this._getAccount.bind(this), putAccount: this._putAccount.bind(this) },
        address,
        accountFields,
      ),
    )
  }

  /**
   * Deletes an account from state under the provided `address`.
   * @param address - Address of the account which should be deleted
   */
  async deleteAccount(address: Address) {
    if (this.DEBUG) {
      this._debug(`Delete account ${address}`)
    }

    await this.putAccount(address, undefined)
  }

  /**
   * Adds `value` to the state trie as code, and sets `codeHash` on the account
   * corresponding to `address` to reference this.
   * @param address - Address of the `account` to add the `code` for
   * @param value - The value of the `code`
   */
  putCode(address: Address, value: Uint8Array): Promise<void> {
    return this._withStateLock(() => this._putCode(address, value))
  }

  private async _putCode(address: Address, value: Uint8Array): Promise<void> {
    const codeHash = this.keccakFunction(value)

    // Resolve and validate the account update before touching a dirty code
    // cache. A failed account read/serialization must not leave orphan bytes
    // that a later flush could persist.
    const account = (await this._getAccount(address)) ?? new Account()
    account.codeHash = codeHash
    if (this._caches?.code !== undefined) account.serialize()

    if (this._caches?.code !== undefined) {
      await this._putAccount(address, account)
      this._caches.code.put(address, value)
    } else {
      const key = this._prefixCodeHashes ? concatBytes(CODEHASH_PREFIX, codeHash) : codeHash
      await this._getCodeDB().put(key, value)
      await this._putAccount(address, account)
    }

    if (this.DEBUG) {
      this._debug(`Update codeHash (-> ${short(codeHash)}) for account ${address}`)
    }
  }

  private async _setCodeHash(address: Address, codeHash: Uint8Array): Promise<void> {
    const account = (await this._getAccount(address)) ?? new Account()
    account.codeHash = codeHash
    await this._putAccount(address, account)
  }

  /**
   * Gets the code corresponding to the provided `address`.
   * @param address - Address to get the `code` for
   * @returns {Promise<Uint8Array>} -  Resolves with the code corresponding to the provided address.
   * Returns an empty `Uint8Array` if the account has no associated code.
   */
  getCode(address: Address): Promise<Uint8Array> {
    return this._withStateLock(() => this._getCode(address))
  }

  private async _getCode(address: Address): Promise<Uint8Array> {
    const elem = this._caches?.code?.get(address)
    if (elem !== undefined) {
      return elem.code ?? new Uint8Array(0)
    }
    const account = await this._getAccount(address)
    if (!account) {
      return new Uint8Array(0)
    }
    if (!account.isContract()) {
      return new Uint8Array(0)
    }
    const key = this._prefixCodeHashes
      ? concatBytes(CODEHASH_PREFIX, account.codeHash)
      : account.codeHash
    const code = await this._trie.database().get(key)
    if (code === undefined) {
      // A missing code blob is a corrupt/incomplete database entry, not an
      // empty contract. Do not cache the read as a dirty write: flushing it
      // would otherwise replace the account's non-empty codeHash.
      return new Uint8Array(0)
    }

    this._caches?.code?.put(address, code, false)
    return code
  }

  async getCodeSize(address: Address): Promise<number> {
    const contractCode = await this.getCode(address)
    return contractCode.length
  }

  /**
   * Gets the storage trie for the TVM-internal account identified by the provided address/hash.
   * If the storage trie is not in the local cache ('this._storageTries'),
   *   generates a new storage trie object based on a lookup (shallow copy from 'this._trie'),
   *   applies the storage root of the provided rootAccount (or an
   *   empty trie root if no rootAccount is provided), and stores the new entry
   *   in the local cache.
   * @param addressOrHash Address (or other object) with populated 'bytes', or a raw Uint8Array.
   *   Used to identify the requested storage trie in the local cache and define the
   *   prefix used when creating a new storage trie.
   * @param  rootAccount (Optional) Account object whose 'storageRoot' is to be used as
   *   the root of the new storageTrie returned when there is no pre-existing trie.
   *   If left undefined, the EMPTY_TRIE_ROOT will be used as the root instead.
   * @returns storage MerklePatriciaTrie object
   * @private
   */
  // TODO PR: have a better interface for hashed address pull?
  protected _getStorageTrie(
    addressOrHash: Address | { bytes: Uint8Array } | Uint8Array,
    rootAccount?: Account,
  ): MerklePatriciaTrie {
    // use hashed key for lookup from storage cache
    const addressBytes: Uint8Array =
      addressOrHash instanceof Uint8Array ? addressOrHash : this.keccakFunction(addressOrHash.bytes)
    // Using deprecated bytesToUnprefixedHex for performance: used as object keys for trie cache lookups.
    const addressHex: string = bytesToUnprefixedHex(addressBytes)
    let storageTrie = this._storageTries[addressHex]
    if (storageTrie === undefined) {
      const keyPrefix = this._prefixStorageTrieKeys ? addressBytes.slice(0, 7) : undefined
      // Storage nodes share the account trie's database but not its checkpoints.
      // Retain old nodes for rollback and leave the persisted world root alone.
      storageTrie = this._trie.shallowCopy(false, {
        keyPrefix,
        useNodePruning: false,
        useRootPersistence: false,
      })
      if (rootAccount !== undefined) {
        storageTrie.root(rootAccount.storageRoot)
      } else {
        storageTrie.root(storageTrie.EMPTY_TRIE_ROOT)
      }
      storageTrie.flushCheckpoints()
      this._storageTries[addressHex] = storageTrie
    }
    return storageTrie
  }

  /**
   * Gets the storage trie for an account from the storage
   * cache or does a lookup.
   * @private
   */
  protected _getAccountTrie(): MerklePatriciaTrie {
    return this._trie
  }

  /**
   * Gets the storage trie for an account from the storage
   * cache or does a lookup.
   * @private
   */
  protected _getCodeDB(): DB {
    return this._trie.database()
  }

  /**
   * Gets the storage value associated with the provided `address` and `key`. This method returns
   * the shortest representation of the stored value.
   * @param address -  Address of the account to get the storage for
   * @param key - Key in the account's storage to get the value for. Must be 32 bytes long.
   * @returns - The storage value for the account
   * corresponding to the provided address at the provided key.
   * If this does not exist an empty `Uint8Array` is returned.
   */
  getStorage(address: Address, key: Uint8Array): Promise<Uint8Array> {
    return this._withStateLock(() => this._getStorage(address, key))
  }

  private _getOriginalStorage(
    address: Address,
    key: Uint8Array,
  ): Promise<{ value: Uint8Array; provisional: boolean }> {
    return this._withStateLock(() => this._readStorage(address, key))
  }

  private async _readStorage(
    address: Address,
    key: Uint8Array,
  ): Promise<{ value: Uint8Array; provisional: boolean }> {
    if (key.length !== 32) {
      throw EthereumJSErrorWithoutCode('Storage key must be 32 bytes long')
    }
    const cachedValue = this._caches?.storage?.get(address, key)
    if (cachedValue !== undefined) {
      const decoded = RLP.decode(cachedValue ?? new Uint8Array(0)) as Uint8Array
      return { value: decoded, provisional: false }
    }

    const { account, missingNode: accountMissing } = await this._readAccount(address)
    if (!account) {
      return { value: new Uint8Array(), provisional: accountMissing }
    }
    const trie = this._getStorageTrie(address, account)
    let value: Uint8Array | null
    try {
      value = await trie.get(key, true)
    } catch (error) {
      if (!(error instanceof Error && error.message === 'Missing node in DB')) throw error
      return { value: new Uint8Array(), provisional: true }
    }
    this._caches?.storage?.put(address, key, value ?? hexToBytes('0x80'), false)
    const decoded = RLP.decode(value ?? new Uint8Array(0)) as Uint8Array
    return { value: decoded, provisional: false }
  }

  private async _getStorage(address: Address, key: Uint8Array): Promise<Uint8Array> {
    return (await this._readStorage(address, key)).value
  }

  /**
   * Modifies the storage trie of an account.
   * @private
   * @param address -  Address of the account whose storage is to be modified
   * @param modifyTrie - Function to modify the storage trie of the account
   */
  protected async _modifyContractStorage(
    address: Address,
    account: Account,
    modifyTrie: (storageTrie: MerklePatriciaTrie) => void | Promise<void>,
  ): Promise<void> {
    const storageTrie = this._getStorageTrie(address, account)
    const previousRoot = account.storageRoot
    try {
      await modifyTrie(storageTrie)
      account.storageRoot = storageTrie.root()
      await this._putAccount(address, account)
    } catch (error) {
      // Keep the cached trie aligned with the last saved account root.
      account.storageRoot = previousRoot
      storageTrie.root(previousRoot)
      throw error
    }
  }

  protected async _writeContractStorage(
    address: Address,
    account: Account,
    key: Uint8Array,
    value: Uint8Array,
  ) {
    await this._modifyContractStorage(address, account, async (storageTrie) => {
      if (value instanceof Uint8Array && value.length) {
        // format input
        const encodedValue = RLP.encode(value)
        if (this.DEBUG) {
          this._debug(`Update contract storage for account ${address} to ${short(value)}`)
        }
        await storageTrie.put(key, encodedValue)
      } else {
        // deleting a value
        if (this.DEBUG) {
          this._debug(`Delete contract storage for account`)
        }
        await storageTrie.del(key)
      }
    })
  }

  /**
   * Adds value to the state trie for the `account`
   * corresponding to `address` at the provided `key`.
   * @param address -  Address to set a storage value for
   * @param key - Key to set the value at. Must be 32 bytes long.
   * @param value - Value to set at `key` for account corresponding to `address`.
   * Cannot be more than 32 bytes. Leading zeros are stripped.
   * If it is a empty or filled with zeros, deletes the value.
   */
  putStorage(address: Address, key: Uint8Array, value: Uint8Array): Promise<void> {
    return this._withStateLock(() => this._putStorage(address, key, value))
  }

  private async _putStorage(address: Address, key: Uint8Array, value: Uint8Array): Promise<void> {
    if (key.length !== 32) {
      throw EthereumJSErrorWithoutCode('Storage key must be 32 bytes long')
    }

    if (value.length > 32) {
      throw EthereumJSErrorWithoutCode('Storage value cannot be longer than 32 bytes')
    }

    const account = await this._getAccount(address)
    if (!account) {
      throw EthereumJSErrorWithoutCode('putStorage() called on non-existing account')
    }

    value = unpadBytes(value)
    await this._writeContractStorage(address, account, key, value)
    this._caches?.storage?.put(address, key, RLP.encode(value))
  }

  /**
   * Clears all storage entries for the account corresponding to `address`.
   * @param address - Address to clear the storage of
   */
  clearStorage(address: Address): Promise<void> {
    return this._withStateLock(async () => {
      const account = (await this._getAccount(address)) ?? new Account()
      await this._modifyContractStorage(address, account, (storageTrie) => {
        storageTrie.root(storageTrie.EMPTY_TRIE_ROOT)
      })
      this._caches?.storage?.clearStorage(address)
    })
  }

  /**
   * Checkpoints the current state of the StateManager instance.
   * State changes that follow can then be committed by calling
   * `commit` or `reverted` by calling rollback.
   */
  checkpoint(): Promise<void> {
    return this._withStateLock(async () => {
      this._trie.checkpoint()
      this._caches?.checkpoint()
      if (this._checkpointCount === 0) {
        this._preCheckpointTokenIdsCache = new Map(this._tokenIdsCache)
      }
      this._tokenIdsCacheDeltaStack.push(new Map())
      this._tokenIdsIsCompleteStack.push(this._tokenIdsIsComplete)
      this._checkpointCount++
    })
  }

  /**
   * Commits the current change-set to the instance since the
   * last call to checkpoint.
   */
  commit(): Promise<void> {
    return this._withStateLock(() => this._commit())
  }

  private async _commit(): Promise<void> {
    if (this._checkpointCount === 0) {
      throw EthereumJSErrorWithoutCode('Attempted to commit when not checkpointed')
    }
    // setup trie checkpointing
    await this._trie.commit()
    this._caches?.commit()
    this._checkpointCount--

    const delta = this._tokenIdsCacheDeltaStack.pop()
    this._tokenIdsIsCompleteStack.pop()

    if (this._checkpointCount > 0) {
      if (delta && this._tokenIdsCacheDeltaStack.length > 0) {
        const parentDelta = this._tokenIdsCacheDeltaStack[this._tokenIdsCacheDeltaStack.length - 1]
        for (const [key, prevVal] of delta) {
          if (!parentDelta.has(key)) {
            parentDelta.set(key, prevVal)
          }
        }
      }
    } else {
      this.originalStorageCache.clear()
      this._preCheckpointTokenIdsCache = undefined
      // Promote trie-backed token registrations committed by this._trie.commit()
      // immediately so a failed _flush() below cannot drop them from shallowCopy().
      if (this._tokenIdsCache.size > 0) {
        this._tokenIdsCache.forEach((v, k) => {
          if (!this._tokenIds.has(k)) this._invalidateTokenRegistryEncoding()
          this._tokenIds.set(k, v)
        })
        this._tokenIdsCache.clear()
      }
      // The checkpoint is already consumed. A failed flush must not leave a
      // pre-checkpoint token snapshot attached to the newly committed root.
      await this._flush()
    }

    if (this.DEBUG) {
      this._debug(`state checkpoint committed`)
    }
  }

  /**
   * Reverts the current change-set to the instance since the
   * last call to checkpoint.
   */
  revert(): Promise<void> {
    return this._withStateLock(() => this._revert())
  }

  private async _revert(): Promise<void> {
    if (this._checkpointCount === 0) {
      throw EthereumJSErrorWithoutCode('Attempted to revert when not checkpointed')
    }
    // setup trie checkpointing
    await this._trie.revert()
    this._caches?.revert()

    this._storageTries = {}

    this._checkpointCount--
    const delta = this._tokenIdsCacheDeltaStack.pop()
    if (delta) {
      for (const [key, { cached, pending }] of delta) {
        if (cached === undefined) this._tokenIdsCache.delete(key)
        else this._tokenIdsCache.set(key, cached)
        if (pending === undefined) this._pendingTokenIds.delete(key)
        else this._pendingTokenIds.set(key, pending)
      }
    }
    this._tokenIdsIsComplete = this._tokenIdsIsCompleteStack.pop() ?? this._tokenIdsIsComplete

    if (this._checkpointCount === 0) {
      this.originalStorageCache.clear()
      this._preCheckpointTokenIdsCache = undefined
      await this._flush()
    }
  }

  /**
   * Writes all cache items to the trie
   */
  flush(): Promise<void> {
    return this._withStateLock(() => this._flush())
  }

  private async _flush(): Promise<void> {
    if (!this._tokenIdsIsComplete) {
      await this._ensureTokenRegistryComplete()
    }
    const codeItems = this._caches?.code?.pendingWrites() ?? []
    for (const item of codeItems) {
      const addr = createAddressFromString(`0x${item[0]}`)

      const code = item[1].code
      if (code === undefined) {
        continue
      }

      // update code in database
      const codeHash = this.keccakFunction(code)
      const key = this._prefixCodeHashes ? concatBytes(CODEHASH_PREFIX, codeHash) : codeHash
      await this._getCodeDB().put(key, code)

      // update code root of associated account
      await this._setCodeHash(addr, codeHash)
    }
    this._caches?.code?.markFlushed(codeItems)
    const storageItems = this._caches?.storage?.pendingWrites() ?? []
    for (const item of storageItems) {
      const address = createAddressFromString(`0x${item[0]}`)
      const keyHex = item[1]
      const keyBytes = unprefixedHexToBytes(keyHex)
      const value = item[2]

      const decoded = RLP.decode(value ?? new Uint8Array(0)) as Uint8Array
      const account = await this._getAccount(address)
      if (account) {
        await this._writeContractStorage(address, account, keyBytes, decoded)
      }
    }

    this._caches?.storage?.markFlushed(storageItems)
    const accountItems = this._caches?.account?.pendingWrites() ?? []
    let written = 0
    try {
      for (const [addressHex, { accountRLP }] of accountItems) {
        const addressBytes = unprefixedHexToBytes(addressHex)
        if (accountRLP === undefined) await this._trie.del(addressBytes)
        else await this._trie.put(addressBytes, accountRLP)
        written++
      }
    } catch (error) {
      // A later clearCaches() must retain IDs already present in the trie.
      // Decode the written prefix only on failure, keeping normal flushes cheap.
      for (let i = 0; i < written && this._pendingTokenIds.size > 0; i++) {
        const { accountRLP } = accountItems[i][1]
        if (accountRLP !== undefined) this._registerAccountTokens(createAccountFromRLP(accountRLP))
      }
      throw error
    }

    this._caches?.account?.markFlushed(accountItems)
    // A successful flush also registers IDs whose last holder was deleted
    // before the flush. Within a checkpoint, revert restores the pending IDs.
    for (const [id, value] of this._pendingTokenIds) this._setTokenIdsCache(id, value)
    this._pendingTokenIds.clear()

    if (this._checkpointCount === 0 && this._tokenIdsCache.size > 0) {
      this._tokenIdsCache.forEach((v, k) => {
        if (!this._tokenIds.has(k)) this._invalidateTokenRegistryEncoding()
        this._tokenIds.set(k, v)
      })
      this._tokenIdsCache.clear()
    }
    if (this._checkpointCount === 0 && this._tokenIdsIsComplete) {
      const root = this._trie.root()
      if (this._persistedTokenRoot === undefined || !equalsBytes(root, this._persistedTokenRoot)) {
        await this._persistTokenIdsForRoot(root, this._tokenIds)
        this._persistedTokenRoot = root.slice()
        this._cacheTokenIdsForRoot(bytesToHex(root), new Map(this._tokenIds))
      }
    }
  }

  /**
   * Gets the state-root of the Merkle-Patricia trie representation
   * of the state of this StateManager, flushing cached writes first.
   * Open checkpoints remain available for commit or revert after this call.
   * @returns {Promise<Uint8Array>} - Returns the state-root of the `StateManager`
   */
  getStateRoot(): Promise<Uint8Array> {
    return this._withStateLock(async () => {
      await this._flush()
      return this._trie.root().slice()
    })
  }

  private _assertNoCheckpoints(operation: string) {
    if (this._checkpointCount !== 0 || this._trie.hasCheckpoints()) {
      throw EthereumJSErrorWithoutCode(`Cannot ${operation} with uncommitted checkpoints`)
    }
  }

  /**
   * Adopts both accounts and token history from an execution copy sharing this
   * database. No account scan or temporary registry persistence is needed.
   * Neither instance may have an open checkpoint. The receiver keeps its namespace.
   */
  async adoptState(source: MerkleStateManager): Promise<void> {
    // Reciprocal adoptions must acquire locks in the same order or each could
    // hold one manager while waiting for the other. Keep the receiver locked
    // until installation; the source can resume once its snapshot is captured.
    const lockedManagers =
      source === this
        ? [this]
        : this._stateLockOrderId < source._stateLockOrderId
          ? [this, source]
          : [source, this]
    for (const manager of lockedManagers) await manager._stateLock.acquire()
    let sourceLockHeld = source !== this
    try {
      this._assertNoCheckpoints('adopt state')
      source._assertNoCheckpoints('adopt state')
      await source._flush()
      source._assertNoCheckpoints('adopt state')
      if (!source._tokenIdsIsComplete) {
        throw EthereumJSErrorWithoutCode('Cannot adopt an incomplete token registry')
      }

      const root = source._trie.root().slice()
      const tokenIds = new Map(source._tokenIds)
      // The snapshot is now detached from source memory. Release its lock so
      // source execution can continue while the receiver persists the snapshot.
      if (sourceLockHeld) {
        source._stateLock.release()
        sourceLockHeld = false
      }
      if (source !== this) await this._flush()
      if (!(await this._trie.checkRoot(root))) {
        throw EthereumJSErrorWithoutCode('State trie does not contain adopted root')
      }
      this._assertNoCheckpoints('adopt state')
      await this._persistAdoptedState(root, tokenIds)
      this._installStateRoot(root, tokenIds, true, true)
      this._persistedTokenRoot = root.slice()
    } finally {
      for (const manager of lockedManagers.reverse()) {
        if (source !== this && manager === source && !sourceLockHeld) continue
        manager._stateLock.release()
      }
    }
  }

  private async _persistAdoptedState(root: Uint8Array, tokenIds: Map<bigint, bigint>) {
    if (!this._trie['_opts'].useRootPersistence) {
      return this._persistTokenIdsForRoot(root, tokenIds)
    }

    // Different token histories can share an account root. Stage both references
    // in one database batch while the live trie and its pruning data stay intact.
    const db = this._trie.database()
    const namespacePersisted = this._tokenRegistryNamespacePersisted
    db.checkpoint(this._trie.root())
    try {
      await this._persistTokenIdsForRoot(root, tokenIds)
      await this._trie.persistRoot(root)
      await db.commit()
    } catch (error) {
      await db.revert()
      this._tokenRegistryNamespacePersisted = namespacePersisted
      throw error
    }
  }

  /**
   * Sets the state of the instance to that represented
   * by the provided `stateRoot`. Will error if there are uncommitted
   * checkpoints on the instance or if the state root does not exist in
   * the state trie.
   * @param stateRoot - The state-root to reset the instance to
   */
  setStateRoot(stateRoot: Uint8Array, clearCache: boolean = true): Promise<void> {
    const root = Uint8Array.from(stateRoot)
    return this._withStateLock(() => this._setStateRoot(root, clearCache))
  }

  private async _setStateRoot(stateRoot: Uint8Array, clearCache: boolean) {
    this._assertNoCheckpoints('set state root')
    await this._flush()

    if (!equalsBytes(stateRoot, this._trie.EMPTY_TRIE_ROOT)) {
      const hasRoot = await this._trie.checkRoot(stateRoot)
      if (!hasRoot) {
        throw EthereumJSErrorWithoutCode('State trie does not contain state root')
      }
    }

    if (equalsBytes(stateRoot, this._trie.root())) {
      this._assertNoCheckpoints('set state root')
      if (clearCache) {
        this._caches?.clear()
        this.originalStorageCache.clear()
      }
      return
    }

    // Resolve everything before changing the live root or any of its caches.
    // A database failure must leave the previous state available for retry.
    const cached = this._getCachedTokenIdsForRoot(bytesToHex(stateRoot))
    const persisted = cached ?? (await this._loadPersistedTokenIdsForRoot(stateRoot))
    const registry =
      persisted !== undefined
        ? { tokenIds: new Map(persisted), complete: true }
        : await this._scanTokenIdsForRoot(stateRoot)
    this._installStateRoot(stateRoot, registry.tokenIds, registry.complete, clearCache)
  }

  private _installStateRoot(
    root: Uint8Array,
    tokenIds: Map<bigint, bigint>,
    complete: boolean,
    clearCache: boolean,
  ) {
    this._assertNoCheckpoints('install state root')
    this._trie.root(root.slice())
    if (clearCache) this._caches?.clear()
    this.originalStorageCache.clear()
    this._storageTries = {}
    this._tokenIds = tokenIds
    this._invalidateTokenRegistryEncoding()
    this._tokenIdsCache = new Map()
    this._pendingTokenIds.clear()
    this._tokenIdsIsComplete = complete
    if (complete) this._cacheTokenIdsForRoot(bytesToHex(root), new Map(tokenIds))
  }

  /**
   * Persists a full snapshot, including token history that is not committed by
   * the account trie root. Requires all checkpoints to be committed or reverted.
   */
  getStateSnapshot(): Promise<MerkleStateSnapshot> {
    return this._withStateLock(async () => {
      this._assertNoCheckpoints('snapshot state')
      await this._flush()
      if (!this._tokenIdsIsComplete) {
        throw EthereumJSErrorWithoutCode('Cannot snapshot an incomplete token registry')
      }
      const tokenRegistryRoot = await this._persistTokenRegistryBlob(this._tokenIds)
      this._assertNoCheckpoints('snapshot state')
      return {
        stateRoot: this._trie.root().slice(),
        tokenRegistryRoot: tokenRegistryRoot.slice(),
        tokenRegistryNamespace: this._tokenRegistryNamespace.slice(),
      }
    })
  }

  /**
   * Restores an exact account/token snapshot. The receiving instance keeps its
   * own namespace so restoring a snapshot cannot grant writes to another branch.
   */
  setStateSnapshot(snapshot: MerkleStateSnapshot, clearCache = true): Promise<void> {
    const stateRoot = Uint8Array.from(snapshot.stateRoot)
    const tokenRegistryRoot = Uint8Array.from(snapshot.tokenRegistryRoot)
    return this._withStateLock(async () => {
      this._assertNoCheckpoints('set state snapshot')
      await this._flush()
      if (!(await this._trie.checkRoot(stateRoot))) {
        throw EthereumJSErrorWithoutCode('State trie does not contain snapshot root')
      }
      const encoded = await this._trie
        .database()
        .get(concatBytes(TOKEN_SNAPSHOT_PREFIX, tokenRegistryRoot))
      if (encoded === undefined || !equalsBytes(this.keccakFunction(encoded), tokenRegistryRoot)) {
        throw EthereumJSErrorWithoutCode('Missing or invalid token registry snapshot')
      }
      const tokenIds = this._decodeTokenIds(encoded)
      this._installStateRoot(stateRoot, tokenIds, true, clearCache)
    })
  }

  protected _getCachedTokenIdsForRoot(rootHex: string): Map<bigint, bigint> | undefined {
    const cached = this._tokenIdsByRoot.get(rootHex)
    if (cached !== undefined) {
      this._tokenIdsByRoot.delete(rootHex)
      this._tokenIdsByRoot.set(rootHex, cached)
    }
    return cached
  }

  protected _cacheTokenIdsForRoot(rootHex: string, map: Map<bigint, bigint>) {
    if (this._tokenIdsByRoot.has(rootHex)) {
      this._tokenIdsByRoot.delete(rootHex)
    } else if (this._tokenIdsByRoot.size >= this._maxTokenRootsCacheSize) {
      const oldestKey = this._tokenIdsByRoot.keys().next().value
      if (oldestKey !== undefined) {
        this._tokenIdsByRoot.delete(oldestKey)
      }
    }
    this._tokenIdsByRoot.set(rootHex, map)
  }

  private _decodeTokenIds(encoded: Uint8Array): Map<bigint, bigint> {
    const decoded = RLP.decode(encoded)
    if (!Array.isArray(decoded) || decoded.some((item) => !(item instanceof Uint8Array))) {
      throw EthereumJSErrorWithoutCode('Invalid persisted token registry')
    }
    return new Map((decoded as Uint8Array[]).map((item) => [bytesToBigInt(item), 1n]))
  }

  private _encodeTokenIds(tokenIds: Map<bigint, bigint>): Uint8Array {
    const ids = Array.from(tokenIds.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return RLP.encode(ids.map((id) => bigIntToUnpaddedBytes(id)))
  }

  private _invalidateTokenRegistryEncoding() {
    this._encodedTokenIds = undefined
    this._encodedTokenRoot = undefined
    this._tokenBlobPersisted = false
    this._persistedTokenRoot = undefined
  }

  private async _persistTokenRegistryBlob(tokenIds: Map<bigint, bigint>): Promise<Uint8Array> {
    if (tokenIds !== this._tokenIds) {
      const encoded = this._encodeTokenIds(tokenIds)
      const hash = this.keccakFunction(encoded) as Uint8Array
      await this._trie.database().put(concatBytes(TOKEN_SNAPSHOT_PREFIX, hash), encoded)
      return hash
    }
    const encoded = (this._encodedTokenIds ??= this._encodeTokenIds(tokenIds))
    const hash = (this._encodedTokenRoot ??= this.keccakFunction(encoded) as Uint8Array)
    if (!this._tokenBlobPersisted) {
      await this._trie.database().put(concatBytes(TOKEN_SNAPSHOT_PREFIX, hash), encoded)
      this._tokenBlobPersisted = true
    }
    return hash
  }

  private async _decodeRootTokenIds(raw: Uint8Array): Promise<Map<bigint, bigint>> {
    const decoded = RLP.decode(raw)
    // Nested list distinguishes new content references from legacy lists of IDs.
    if (Array.isArray(decoded) && decoded.length === 1 && Array.isArray(decoded[0])) {
      const [hash] = decoded[0]
      if (!(hash instanceof Uint8Array) || decoded[0].length !== 1) {
        throw EthereumJSErrorWithoutCode('Invalid token registry reference')
      }
      const encoded = await this._trie.database().get(concatBytes(TOKEN_SNAPSHOT_PREFIX, hash))
      if (encoded === undefined || !equalsBytes(this.keccakFunction(encoded), hash)) {
        throw EthereumJSErrorWithoutCode('Missing or invalid token registry snapshot')
      }
      return this._decodeTokenIds(encoded)
    }
    return this._decodeTokenIds(raw)
  }

  protected async _loadPersistedTokenIdsForRoot(
    root: Uint8Array,
  ): Promise<Map<bigint, bigint> | undefined> {
    // Each copy owns a separate namespace for root lookups. Ancestor namespaces
    // provide read-only baselines for roots that this branch has not written.
    const pending = [
      new Uint8Array(),
      ...this._tokenRegistryParentNamespaces.slice().reverse(),
      this._tokenRegistryNamespace,
    ]
    const visited = new Set<string>()
    const db = this._trie.database()
    while (pending.length > 0) {
      const namespace = pending.pop()!
      const id = bytesToHex(namespace)
      if (visited.has(id)) continue
      visited.add(id)
      const raw = await db.get(concatBytes(TOKEN_REGISTRY_PREFIX, namespace, root))
      if (raw !== undefined) return this._decodeRootTokenIds(raw)
      if (namespace.length === 0) continue
      const metadata = await db.get(concatBytes(TOKEN_NAMESPACE_PREFIX, namespace))
      if (metadata === undefined) continue
      const parents = RLP.decode(metadata)
      if (
        !Array.isArray(parents) ||
        parents.some(
          (parent) =>
            !(parent instanceof Uint8Array) || (parent.length !== 0 && parent.length !== 32),
        )
      ) {
        throw EthereumJSErrorWithoutCode('Invalid token registry namespace metadata')
      }
      for (let i = parents.length - 1; i >= 0; i--) pending.push(parents[i] as Uint8Array)
    }
    return undefined
  }

  protected async _persistTokenIdsForRoot(
    root: Uint8Array,
    tokenIds: Map<bigint, bigint>,
  ): Promise<void> {
    if (!this._persistTokenRegistry) return
    // Root lookups select the latest registry for this branch. Immutable full
    // snapshots distinguish different histories that have the same account root.
    const db = this._trie.database()
    if (this._tokenRegistryNamespace.length !== 0 && !this._tokenRegistryNamespacePersisted) {
      const namespaceKey = concatBytes(TOKEN_NAMESPACE_PREFIX, this._tokenRegistryNamespace)
      // Reopening a branch supplies only its namespace. Keep its persisted
      // ancestry rather than replacing it with the constructor's empty list.
      if ((await db.get(namespaceKey)) === undefined) {
        await db.put(namespaceKey, RLP.encode(this._tokenRegistryParentNamespaces))
      }
      this._tokenRegistryNamespacePersisted = true
    }
    const key = concatBytes(TOKEN_REGISTRY_PREFIX, this._tokenRegistryNamespace, root)
    const hash = await this._persistTokenRegistryBlob(tokenIds)
    await db.put(key, RLP.encode([[hash]]))
  }

  private async _scanTokenIdsForRoot(
    root: Uint8Array,
  ): Promise<{ tokenIds: Map<bigint, bigint>; complete: boolean }> {
    const tokenIds = new Map<bigint, bigint>()
    if (equalsBytes(root, this._trie.EMPTY_TRIE_ROOT)) return { tokenIds, complete: true }
    const trie = this._trie.shallowCopy()
    trie.root(root)
    try {
      await trie.walkTrie(root, (_nodeRef, node, nibbles, walkController) => {
        const value =
          node instanceof LeafMPTNode || node instanceof BranchMPTNode ? node.value() : null
        if (value !== null && value.length > 0) {
          const account = createAccountFromRLP(value)
          for (const [key] of Object.entries(account.asset)) tokenIds.set(tokenIdFromKey(key), 1n)
        }
        if (node !== null) walkController.allChildren(node, nibbles)
      })
      return { tokenIds, complete: true }
    } catch (error) {
      // Proof tries can legitimately contain only selected paths. Other database
      // and decoding failures must be surfaced, never interpreted as empty state.
      if ((error as Error).message !== 'Missing node in DB') throw error
      return { tokenIds, complete: false }
    }
  }

  protected async _ensureTokenRegistryComplete(): Promise<void> {
    if (this._tokenIdsIsComplete) return
    const root = this._trie.root()
    const cached = this._getCachedTokenIdsForRoot(bytesToHex(root))
    const persisted = cached ?? (await this._loadPersistedTokenIdsForRoot(root))
    const registry =
      persisted !== undefined
        ? { tokenIds: persisted, complete: true }
        : await this._scanTokenIdsForRoot(root)
    for (const [id, value] of registry.tokenIds) {
      if (!this._tokenIds.has(id) && !this._tokenIdsCache.has(id)) {
        if (this._checkpointCount > 0) this._setTokenIdsCache(id, value)
        else {
          this._tokenIds.set(id, value)
          this._invalidateTokenRegistryEncoding()
        }
      }
    }
    this._tokenIdsIsComplete = registry.complete
  }

  /**
   * Dumps the RLP-encoded storage values for an `account` specified by `address`.
   * @param address - The address of the `account` to return storage for
   * @returns {Promise<StorageDump>} - The state of the account as an `Object` map.
   * Keys are are the storage keys, values are the storage values as strings.
   * Both are represented as hex strings without the `0x` prefix.
   */
  dumpStorage(address: Address): Promise<StorageDump> {
    return this._withStateLock(async () => {
      await this._flush()
      const account = await this._getAccount(address)
      if (!account) {
        throw EthereumJSErrorWithoutCode(
          `dumpStorage f() can only be called for an existing account`,
        )
      }
      const trie = this._getStorageTrie(address, account)
      return (await trie.getValueMap()).values
    })
  }

  /**
   Dumps a limited number of RLP-encoded storage values for an account specified by `address`,
   starting from `startKey` or greater.
   @param address - The address of the `account` to return storage for.
   @param startKey - The bigint representation of the smallest storage key that will be returned.
   @param limit - The maximum number of storage values that will be returned.
   @returns {Promise<StorageRange>} - A {@link StorageRange} object that will contain at most `limit` entries in its `storage` field.
   The object will also contain `nextKey`, the next (hashed) storage key after the range included in `storage`.
   */
  dumpStorageRange(address: Address, startKey: bigint, limit: number): Promise<StorageRange> {
    return this._withStateLock(() => this._dumpStorageRange(address, startKey, limit))
  }

  private async _dumpStorageRange(
    address: Address,
    startKey: bigint,
    limit: number,
  ): Promise<StorageRange> {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw EthereumJSErrorWithoutCode(`Limit is not a proper uint.`)
    }

    await this._flush()
    const account = await this._getAccount(address)
    if (!account) {
      throw EthereumJSErrorWithoutCode(`Account does not exist.`)
    }

    const trie = this._getStorageTrie(address, account)

    return trie.getValueMap(startKey, limit).then((value) => {
      const values = value.values
      const dump = Object.create(null)
      for (const key of Object.keys(values)) {
        const val = values[key]
        dump[key] = {
          key: null,
          value: val,
        }
      }

      return {
        storage: dump,
        nextKey: value.nextKey,
      }
    })
  }

  /**
   * Initializes the provided genesis state into the state trie.
   * Will error if there are uncommitted checkpoints on the instance.
   * @param initState address -> balance | [balance, code, storage]
   */
  generateCanonicalGenesis(initState: any): Promise<void> {
    return this._withStateLock(() => this._generateCanonicalGenesis(initState))
  }

  private async _generateCanonicalGenesis(initState: any): Promise<void> {
    this._assertNoCheckpoints('create genesis state')
    if (this.DEBUG) {
      this._debug(`Save genesis state into the state trie`)
    }
    const addresses = Object.keys(initState)
    for (const address of addresses) {
      const addr = createAddressFromString(address)
      const state = initState[address]
      if (!Array.isArray(state)) {
        // Prior format: address -> balance
        const account = createAccount({ balance: state })
        await this._putAccount(addr, account)
      } else {
        // New format: address -> [balance, code, storage]
        const [balance, code, storage, nonce] = state
        const account = createAccount({ balance, nonce })
        await this._putAccount(addr, account)
        if (code !== undefined) {
          await this._putCode(addr, toBytes(code))
        }
        if (storage !== undefined) {
          for (const [key, value] of storage) {
            await this._putStorage(addr, toBytes(key), toBytes(value))
          }
        }
      }
    }
    await this._flush()
  }

  /**
   * Checks whether there is a state corresponding to a stateRoot
   */
  hasStateRoot(root: Uint8Array): Promise<boolean> {
    return this._withStateLock(() => this._trie.checkRoot(root))
  }

  /**
   * Copies the current instance of the `StateManager`
   * at the last fully committed point, i.e. as if all current
   * checkpoints were reverted.
   *
   * Caches are downleveled (so: adopted for short-term usage)
   * by default.
   *
   * This means in particular:
   * 1. For caches instantiated as an LRU cache type
   * the copy() method will instantiate with an ORDERED_MAP cache
   * instead, since copied instances are mostly used in
   * short-term usage contexts and LRU cache instantiation would create
   * a large overhead here.
   * 2. The underlying trie object is initialized with 0 cache size
   *
   * Both adoptions can be deactivated by setting `downlevelCaches` to
   * `false`.
   *
   * Cache values are generally not copied along regardless of the
   * `downlevelCaches` setting.
   */
  shallowCopy(
    downlevelCaches = true,
    options: { persistTokenRegistry?: boolean } = {},
  ): MerkleStateManager {
    const common = this.common.copy()
    common.setHardfork(this.common.hardfork())

    const cacheSize = !downlevelCaches ? this._trie['_opts']['cacheSize'] : 0
    // Copies share nodes with the parent. Only the parent may prune them or
    // publish a new world root, even when the copy persists its own registry.
    const trie = this._trie.shallowCopy(false, {
      cacheSize,
      useNodePruning: false,
      useRootPersistence: false,
    })
    // The copy has no checkpoint scratch data. Its root and token registrations
    // must both refer to the state before the outermost open checkpoint.
    const checkpoint = this._trie.database().checkpoints[0]
    if (checkpoint !== undefined) trie.root(checkpoint.root)
    const prefixCodeHashes = this._prefixCodeHashes
    const prefixStorageTrieKeys = this._prefixStorageTrieKeys

    const copy = new MerkleStateManager({
      common,
      trie,
      prefixStorageTrieKeys,
      prefixCodeHashes,
      caches: this._caches?.shallowCopy(downlevelCaches),
      isReplica: true,
      persistTokenRegistry: options.persistTokenRegistry ?? false,
      tokenRegistryNamespace: options.persistTokenRegistry
        ? undefined
        : this._tokenRegistryNamespace,
    })
    copy._tokenRegistryParentNamespaces = [
      this._tokenRegistryNamespace.slice(),
      ...this._tokenRegistryParentNamespaces.map((namespace) => namespace.slice()),
    ]
    copy._tokenIds = new Map(this._tokenIds)
    // _tokenIdsCache holds only trie-backed registrations (dirty cache writes live in _pendingTokenIds).
    copy._tokenIdsCache = new Map(this._preCheckpointTokenIdsCache ?? this._tokenIdsCache)
    copy._tokenIdsIsComplete = this._tokenIdsIsCompleteStack[0] ?? this._tokenIdsIsComplete
    copy._tokenIdsByRoot = new Map()
    const currentRootHex = bytesToHex(copy._trie.root())
    const currentCached = this._tokenIdsByRoot.get(currentRootHex)
    if (this._checkpointCount === 0 && copy._tokenIdsIsComplete) {
      // Include only registrations backed by the copied root, excluding dirty accounts.
      const registrations = new Map(copy._tokenIds)
      for (const [id, value] of copy._tokenIdsCache) registrations.set(id, value)
      copy._cacheTokenIdsForRoot(currentRootHex, registrations)
    } else if (currentCached !== undefined) {
      copy._cacheTokenIdsForRoot(currentRootHex, new Map(currentCached))
    }
    return copy
  }

  /**
   * Clears all underlying caches
   */
  clearCaches() {
    this._caches?.clear()
    this._storageTries = {}
    for (const id of this._pendingTokenIds.keys()) this._saveTokenDelta(id)
    this._pendingTokenIds.clear()
    this.originalStorageCache.clear()
  }

  /**
   * Returns the applied key for a given address
   * Used for saving preimages
   * @param address - The address to return the applied key
   * @returns {Uint8Array} - The applied key (e.g. hashed address)
   */
  getAppliedKey(address: Uint8Array): Uint8Array {
    return this._trie['appliedKey'](address)
  }

  /**
   * Checks whether the token ID exists
   * @param tokenId - exact TRC-10 token ID to check
   */
  tokenIdExists(tokenId: bigint): Promise<boolean> {
    return this._withStateLock(async () => {
      if (
        this._pendingTokenIds.has(tokenId) ||
        this._tokenIds.has(tokenId) ||
        this._tokenIdsCache.has(tokenId)
      )
        return true
      if (this._tokenIdsIsComplete) return false
      await this._ensureTokenRegistryComplete()
      return this._tokenIds.has(tokenId) || this._tokenIdsCache.has(tokenId)
    })
  }
}
