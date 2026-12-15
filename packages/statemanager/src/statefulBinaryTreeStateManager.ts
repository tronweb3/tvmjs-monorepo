import { blake3 } from '@noble/hashes/blake3.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { BinaryTree } from '@tvmjs/binarytree'
import { BinaryTreeAccessedStateType } from '@tvmjs/common'
import { RLP } from '@tvmjs/rlp'
import type { Address, BinaryTreeExecutionWitness, PrefixedHexString } from '@tvmjs/util'
import {
  Account,
  BINARY_TREE_CODE_CHUNK_SIZE,
  BINARY_TREE_CODE_OFFSET,
  BINARY_TREE_NODE_WIDTH,
  BinaryTreeLeafType,
  EthereumJSErrorWithoutCode,
  KECCAK256_NULL,
  Lock,
  MapDB,
  bigIntToBytes,
  bytesToBigInt,
  bytesToHex,
  chunkifyBinaryTreeCode,
  createAddressFromString,
  createPartialAccount,
  createPartialAccountFromRLP,
  decodeBinaryTreeLeafBasicData,
  encodeBinaryTreeLeafBasicData,
  equalsBytes,
  getBinaryTreeIndicesForCodeChunk,
  getBinaryTreeKeyForStorageSlot,
  getBinaryTreeStem,
  hexToBigInt,
  hexToBytes,
  isDebugEnabled,
  padToEven,
  setLengthLeft,
  setLengthRight,
  short,
  unprefixedHexToBytes,
} from '@tvmjs/util'
import debugDefault from 'debug'

import { OriginalStorageCache } from './cache/originalStorageCache.ts'
import { modifyAccountFields } from './util.ts'

import type {
  AccountFields,
  BinaryTreeAccessWitnessInterface,
  BinaryTreeAccessedStateWithAddress,
  GenesisState,
  StateManagerInterface,
  StorageDump,
  StoragePair,
  StorageRange,
} from '@tvmjs/common'
import type { Debugger } from 'debug'
import type { Caches } from './cache/caches.ts'
import type { BinaryTreeState, StatefulBinaryTreeStateManagerOpts } from './types.ts'

const ZEROVALUE = '0x0000000000000000000000000000000000000000000000000000000000000000'
export class StatefulBinaryTreeStateManager implements StateManagerInterface {
  protected _debug: Debugger
  protected _caches?: Caches
  private readonly stateLock = new Lock()

  preStateRoot: Uint8Array
  originalStorageCache: OriginalStorageCache
  hashFunction: (input: Uint8Array) => Uint8Array

  protected _tree: BinaryTree

  protected _checkpointCount: number

  get checkpointDepth(): number {
    return this._checkpointCount
  }

  // Post-state provided from the executionWitness.
  // Should not update. Used for comparing our computed post-state with the canonical one.
  private _postState: BinaryTreeState = {}

  /**
   * StateManager is run in DEBUG mode (default: false)
   * Taken from DEBUG environment variable
   *
   * Safeguards on debug() calls are added for
   * performance reasons to avoid string literal evaluation
   * @hidden
   */
  protected readonly DEBUG: boolean = false

  private keccakFunction: Function

  constructor(opts: StatefulBinaryTreeStateManagerOpts) {
    // Skip DEBUG calls unless 'tvmjs' included in environmental DEBUG variables
    this.DEBUG = isDebugEnabled('tvmjs')

    this._checkpointCount = 0

    if (opts.common?.isActivatedEIP(7864) === false) {
      throw EthereumJSErrorWithoutCode('EIP-7864 required for binary tree state management')
    }

    this.hashFunction = opts.hashFunction ?? blake3
    this._tree =
      opts.tree ??
      new BinaryTree({
        hashFunction: this.hashFunction,
        db: new MapDB<string, string | Uint8Array>(),
        useRootPersistence: false,
        cacheSize: 0,
      })
    this._debug = debugDefault('statemanager:binarytree')
    this.originalStorageCache = new OriginalStorageCache(this.getStorage.bind(this))
    this._caches = opts.caches
    this.keccakFunction = keccak_256
    this.preStateRoot = new Uint8Array(32) // Initial state root is zeroes
  }

  /**
   * Gets the account associated with `address` or `undefined` if account does not exist
   * @param address - Address of the `account` to get
   */
  getAccount = (address: Address) => this.withStateLock(() => this.readAccount(address))

  private readAccount = async (address: Address): Promise<Account | undefined> => {
    const elem = this._caches?.account?.get(address)
    if (elem !== undefined) {
      return elem.accountRLP !== undefined
        ? createPartialAccountFromRLP(elem.accountRLP)
        : undefined
    }

    const account = await this.readTreeAccount(address)
    if (account === undefined) this._caches?.account?.put(address, undefined, false, false)
    return account
  }

  private async readTreeAccount(address: Address): Promise<Account | undefined> {
    const stem = getBinaryTreeStem(this.hashFunction, address, 0)

    // First retrieve the account "header" values from the trie
    const accountValues = await this._tree.get(stem, [
      BinaryTreeLeafType.BasicData,
      BinaryTreeLeafType.CodeHash,
    ])

    let account
    if (accountValues[0] !== null && accountValues[0] !== undefined) {
      const basicData = decodeBinaryTreeLeafBasicData(accountValues[0]!)
      account = createPartialAccount({
        version: basicData.version,
        balance: basicData.balance,
        nonce: basicData.nonce,
        // Codehash is either untouched (i.e. null) or deleted (i.e. overwritten with zeros)
        codeHash:
          accountValues[1] === null ||
          accountValues[1] === undefined ||
          equalsBytes(accountValues[1], new Uint8Array(32))
            ? KECCAK256_NULL
            : accountValues[1],
        codeSize: basicData.codeSize,
        storageRoot: KECCAK256_NULL,
      })
    } else if (accountValues[1] === undefined || accountValues[1] === null) {
      // account does not exist if both basic fields and codehash are undefined
      if (this.DEBUG) {
        this._debug(`getAccount address=${address.toString()} from DB (non-existent)`)
      }
    }

    if (this.DEBUG) {
      this._debug(`getAccount address=${address.toString()} stem=${short(stem)}`)
    }
    return account
  }

  public initBinaryTreeExecutionWitness(
    _blockNum: bigint,
    executionWitness?: BinaryTreeExecutionWitness | null,
  ) {
    if (executionWitness === null || executionWitness === undefined) {
      const errorMsg = `Invalid executionWitness=${executionWitness} for initBinaryTreeExecutionWitness`
      this._debug(errorMsg)
      throw Error(errorMsg)
    }

    this.preStateRoot = hexToBytes(executionWitness.parentStateRoot) // set prestate root

    // Populate the post-state from the executionWitness

    const postStateRaw = executionWitness.stateDiff.flatMap(({ stem, suffixDiffs }) => {
      const suffixDiffPairs = suffixDiffs.map(({ newValue, currentValue, suffix }) => {
        const key = `${stem}${padToEven(Number(suffix).toString(16))}` as PrefixedHexString
        // A postState value of null means there was no change from the preState.
        // In this implementation, we therefore replace null with the preState.
        const value = newValue ?? currentValue

        return {
          [key]: value,
        }
      })

      return suffixDiffPairs
    })

    const postState = postStateRaw.reduce((prevValue, currentValue) => {
      const acc = { ...prevValue, ...currentValue }
      return acc
    }, {})

    this._postState = postState

    this._debug(`initBinaryTreeExecutionWitness postState=${JSON.stringify(this._postState)}`)
  }

  /**
   * Saves an account into state under the provided `address`.
   * @param address - Address under which to store `account`
   * @param account - The account to store or undefined if to be deleted
   */
  putAccount = (address: Address, account?: Account) =>
    this.withStateLock(() => this.writeAccount(address, account))

  private writeAccount = async (address: Address, account?: Account): Promise<void> => {
    if (this.DEBUG) {
      this._debug(
        `putAccount address=${address} nonce=${account?._nonce} balance=${
          account?._balance
        } contract=${account?._codeHash !== null && account?.isContract() ? 'yes' : 'no'} empty=${
          account !== undefined &&
          account._nonce !== null &&
          account._balance !== null &&
          account._codeHash !== null &&
          account.isEmpty()
            ? 'yes'
            : 'no'
        }`,
      )
    }
    if (this._caches?.account === undefined) {
      if (account !== undefined) {
        await this._writeAccountToTree(address, account)
      } else {
        // Delete account
        await this.removeAccount(address)
      }
    } else {
      if (account !== undefined) {
        this._caches.account.put(address, account, true)
      } else {
        this._caches.deleteAccount(address)
      }
    }
    if (account !== undefined && this._caches?.code !== undefined) {
      const cachedCode = this._caches.code.peek(address)
      if (cachedCode !== undefined) {
        if (account._codeHash === null) {
          this._caches.code.invalidate(address)
        } else {
          const cachedCodeHash =
            cachedCode.code !== undefined ? keccak_256(cachedCode.code) : KECCAK256_NULL
          if (!equalsBytes(cachedCodeHash, account._codeHash)) {
            this._caches.code.invalidate(address)
          }
        }
      }
    }
  }

  /**
   * Hydrate unloaded partial-account fields from the tree (or zero defaults for
   * a brand-new account) so encoding BasicData/CodeHash never throws.
   */
  private async hydrateAccount(address: Address, account: Account): Promise<Account> {
    if (
      account._version !== null &&
      account._nonce !== null &&
      account._balance !== null &&
      account._codeSize !== null &&
      account._codeHash !== null
    ) {
      return account
    }
    const stored = await this.readTreeAccount(address)
    return createPartialAccount({
      version: account._version ?? stored?._version ?? 0,
      nonce: account._nonce ?? stored?._nonce ?? 0n,
      balance: account._balance ?? stored?._balance ?? 0n,
      codeSize: account._codeSize ?? stored?._codeSize ?? 0,
      codeHash: account._codeHash ?? stored?._codeHash ?? KECCAK256_NULL,
      storageRoot: account._storageRoot ?? stored?._storageRoot ?? KECCAK256_NULL,
    })
  }

  /** Writes account data or a deletion directly to the tree without updating caches. */
  private async _writeAccountToTree(address: Address, account?: Account): Promise<void> {
    // Negative cache entries must not create an empty stem in an empty tree.
    if (account === undefined && equalsBytes(this._tree.root(), this._tree.EMPTY_TREE_ROOT)) {
      return
    }
    const hydrated = account === undefined ? undefined : await this.hydrateAccount(address, account)
    const stem = getBinaryTreeStem(this.hashFunction, address, 0)
    await this._tree.put(
      stem,
      [BinaryTreeLeafType.BasicData, BinaryTreeLeafType.CodeHash],
      [
        hydrated === undefined ? null : encodeBinaryTreeLeafBasicData(hydrated),
        hydrated?.codeHash ?? null,
      ],
    )
  }

  /**
   * Deletes an account from state under the provided `address`.
   * @param address - Address of the account which should be deleted
   */
  deleteAccount = (address: Address) => this.withStateLock(() => this.removeAccount(address))

  private removeAccount = async (address: Address): Promise<void> => {
    if (this.DEBUG) {
      this._debug(`Delete account ${address}`)
    }

    this._caches?.deleteAccount(address)

    if (this._caches?.account === undefined) {
      await this._writeAccountToTree(address)
    }
  }

  modifyAccountFields = async (address: Address, accountFields: AccountFields): Promise<void> => {
    await this.withStateLock(() => this.updateAccountFields(address, accountFields))
  }
  private updateAccountFields(address: Address, fields: AccountFields) {
    return modifyAccountFields(
      { getAccount: this.readAccount, putAccount: this.writeAccount },
      address,
      fields,
    )
  }

  putCode = (address: Address, value: Uint8Array): Promise<void> =>
    this.withStateLock(async () => {
      if (this.DEBUG) {
        this._debug(`putCode address=${address.toString()} value=${short(value)}`)
      }

      await this._writeCodeToTree(address, value)
      this._caches?.code?.put(address, value, false)
    })

  // The first stem shares space with the account header and storage. Each
  // subsequent stem can hold a full node's worth of consecutive chunks.
  private *codeChunkBatches(address: Address, count: number) {
    for (let start = 0; start < count; ) {
      const { treeIndex, subIndex } = getBinaryTreeIndicesForCodeChunk(start)
      const length = Math.min(count - start, BINARY_TREE_NODE_WIDTH - subIndex)
      const stem = getBinaryTreeStem(this.hashFunction, address, treeIndex)
      const suffixes = Array.from({ length }, (_, i) => subIndex + i)
      yield { stem, suffixes, start }
      start += length
    }
  }

  private async _writeCodeToTree(address: Address, value: Uint8Array): Promise<void> {
    const cached = this._caches?.account?.get(address)
    const stored = await this.readTreeAccount(address)
    const existing =
      cached === undefined
        ? stored
        : cached.accountRLP === undefined
          ? undefined
          : createPartialAccountFromRLP(cached.accountRLP)
    if (existing === undefined && value.length === 0) return

    // Code is written through. Use the stored header so an unrelated pending
    // nonce or balance change remains discardable until the account is flushed.
    const header = stored ?? new Account()
    const chunks = chunkifyBinaryTreeCode(value)
    const count = Math.max(chunks.length, Math.ceil(header.codeSize / BINARY_TREE_CODE_CHUNK_SIZE))
    header.codeHash = keccak_256(value)
    header.codeSize = value.length
    const multipleStems = count > BINARY_TREE_NODE_WIDTH - BINARY_TREE_CODE_OFFSET
    if (multipleStems) this._tree.checkpoint()
    try {
      for (const { stem, suffixes, start } of this.codeChunkBatches(address, count)) {
        // A null leaf removes trailing chunks when code shrinks or is cleared.
        const values: (Uint8Array | null)[] = suffixes.map((_, i) => chunks[start + i] ?? null)
        if (start === 0) {
          suffixes.unshift(BinaryTreeLeafType.BasicData, BinaryTreeLeafType.CodeHash)
          values.unshift(encodeBinaryTreeLeafBasicData(header), header.codeHash)
        }
        await this._tree.put(stem, suffixes, values)
      }
      if (count === 0 && stored !== undefined) await this._writeAccountToTree(address, header)
      if (multipleStems) await this._tree.commit()
    } catch (error) {
      if (multipleStems) await this._tree.revert()
      throw error
    }
    const account = existing ?? new Account()
    account.codeHash = header.codeHash
    account.codeSize = header.codeSize
    // A clean cache fill preserves any pre-existing dirty flag on this account.
    this._caches?.account?.put(address, account, true, false)
  }

  getCode = (address: Address): Promise<Uint8Array> =>
    this.withStateLock(async () => {
      if (this.DEBUG) {
        this._debug(`getCode address=${address.toString()}`)
      }

      const elem = this._caches?.code?.get(address)
      if (elem !== undefined) {
        return elem.code ?? new Uint8Array(0)
      }

      const rawAccount = await this.readAccount(address)
      if (!rawAccount) {
        return new Uint8Array(0)
      }
      const account =
        rawAccount._codeHash === null || rawAccount._codeSize === null
          ? await this.hydrateAccount(address, rawAccount)
          : rawAccount
      if (!account.isContract()) {
        return new Uint8Array(0)
      }

      const codeSize = account.codeSize
      const code = new Uint8Array(codeSize)
      const count = Math.ceil(codeSize / BINARY_TREE_CODE_CHUNK_SIZE)
      for (const { stem, suffixes, start } of this.codeChunkBatches(address, count)) {
        const chunks = await this._tree.get(stem, suffixes)
        for (let i = 0; i < suffixes.length; i++) {
          const chunk = chunks[i]
          if (chunk === undefined || chunk === null) {
            throw EthereumJSErrorWithoutCode(
              `expected code chunk at index ${start + i}, got ${chunk}`,
            )
          }
          // Skip the PUSHDATA overflow indicator and any padding in the final chunk.
          const offset = (start + i) * BINARY_TREE_CODE_CHUNK_SIZE
          code.set(
            chunk.subarray(1, 1 + Math.min(BINARY_TREE_CODE_CHUNK_SIZE, codeSize - offset)),
            offset,
          )
        }
      }
      this._caches?.code?.put(address, code, false)

      return code
    })

  getCodeSize = (address: Address): Promise<number> =>
    this.withStateLock(async () => {
      const cached = this._caches?.code?.get(address)
      if (cached !== undefined) {
        return cached.code?.length ?? 0
      }
      // Respect dirty/clean account cache entries (including codeSize changes
      // made before the tree is flushed) rather than reading stale tree data.
      const account = await this.readAccount(address)
      return account === undefined ? 0 : this.readCodeSize(address, account)
    })

  private async readCodeSize(address: Address, account: Account): Promise<number> {
    if (account._codeSize !== null) return account.codeSize
    // A partial account may omit the size. Recover it from the tree's BasicData.
    const stem = getBinaryTreeStem(this.hashFunction, address, 0)
    const [basicData] = await this._tree.get(stem, [BinaryTreeLeafType.BasicData])
    return basicData === null || basicData === undefined
      ? 0
      : decodeBinaryTreeLeafBasicData(basicData).codeSize
  }

  getStorage = (address: Address, key: Uint8Array): Promise<Uint8Array> =>
    this.withStateLock(async () => {
      if (key.length !== 32) {
        throw EthereumJSErrorWithoutCode('Storage key must be 32 bytes long')
      }
      const cachedValue = this._caches?.storage?.get(address, key)
      if (cachedValue !== undefined) {
        const decoded = RLP.decode(cachedValue ?? new Uint8Array(0)) as Uint8Array
        return decoded
      }

      const account = await this.readAccount(address)
      if (!account) {
        return new Uint8Array()
      }
      const storageKey = getBinaryTreeKeyForStorageSlot(
        address,
        bytesToBigInt(key),
        this.hashFunction,
      )
      const [value] = await this._tree.get(storageKey.slice(0, 31), [storageKey[31]])
      // A cached write of zero would create a leaf for a missing slot.
      if (value !== null && value !== undefined) {
        this._caches?.storage?.put(address, key, RLP.encode(value), false)
      }
      return setLengthLeft(value ?? new Uint8Array(0), 32)
    })

  putStorage = (address: Address, key: Uint8Array, value: Uint8Array): Promise<void> =>
    this.withStateLock(async () => {
      this._caches?.storage?.put(address, key, RLP.encode(value))
      if (this._caches?.storage === undefined) {
        await this._writeStorageToTree(address, key, value)
      }
    })

  private async _writeStorageToTree(
    address: Address,
    key: Uint8Array,
    value: Uint8Array,
  ): Promise<void> {
    const storageKey = getBinaryTreeKeyForStorageSlot(
      address,
      bytesToBigInt(key),
      this.hashFunction,
    )
    await this._tree.put(storageKey.slice(0, 31), [storageKey[31]], [setLengthLeft(value, 32)])
  }

  clearStorage = (address: Address): Promise<void> =>
    this.withStateLock(async () => {
      this._caches?.storage?.clearStorage(address)
    })

  checkpoint = (): Promise<void> =>
    this.withStateLock(async () => {
      this._tree.checkpoint()
      this._caches?.checkpoint()
      this._checkpointCount++
    })
  commit = (): Promise<void> =>
    this.withStateLock(async () => {
      if (this._checkpointCount === 0) {
        throw EthereumJSErrorWithoutCode('Attempted to commit when not checkpointed')
      }
      await this._tree.commit()
      this._caches?.commit()
      this._checkpointCount--

      if (this._checkpointCount === 0) {
        this.originalStorageCache.clear()
        await this.flushCaches()
      }

      if (this.DEBUG) {
        this._debug(`state checkpoint committed`)
      }
    })
  revert = (): Promise<void> =>
    this.withStateLock(async () => {
      if (this._checkpointCount === 0) {
        throw EthereumJSErrorWithoutCode('Attempted to revert when not checkpointed')
      }
      await this._tree.revert()
      this._caches?.revert()

      this._checkpointCount--

      if (this._checkpointCount === 0) {
        this.originalStorageCache.clear()
        await this.flushCaches()
      }
    })

  flush = () => this.withStateLock(() => this.flushCaches())

  private async withStateLock<T>(work: () => Promise<T>): Promise<T> {
    await this.stateLock.acquire()
    try {
      return await work()
    } finally {
      this.stateLock.release()
    }
  }

  private async flushCaches(): Promise<void> {
    const codeItems = this._caches?.code?.pendingWrites() ?? []
    for (const item of codeItems) {
      const addr = createAddressFromString(`0x${item[0]}`)

      const code = item[1].code
      if (code === undefined) {
        continue
      }

      await this._writeCodeToTree(addr, code)
    }

    this._caches?.code?.markFlushed(codeItems)
    const storageItems = this._caches?.storage?.pendingWrites() ?? []
    for (const item of storageItems) {
      const address = createAddressFromString(`0x${item[0]}`)
      const keyHex = item[1]
      const keyBytes = unprefixedHexToBytes(keyHex)
      const value = item[2]
      // Clearing an account's storage cache can leave tracked keys without a cached value.
      // Only explicit writes, including an RLP-encoded empty value, should change the tree.
      if (value === undefined) continue

      const decoded = RLP.decode(value) as Uint8Array
      const account = await this.readAccount(address)
      if (account) {
        await this._writeStorageToTree(address, keyBytes, decoded)
      }
    }

    this._caches?.storage?.markFlushed(storageItems)
    const accountItems = this._caches?.account?.pendingWrites() ?? []
    for (const item of accountItems) {
      const address = createAddressFromString(`0x${item[0]}`)
      const elem = item[1]
      if (elem.accountRLP === undefined) {
        await this._writeAccountToTree(address)
      } else {
        const account = createPartialAccountFromRLP(elem.accountRLP)
        await this._writeAccountToTree(address, account)
      }
    }
    this._caches?.account?.markFlushed(accountItems)
  }

  async getComputedValue(
    accessedState: BinaryTreeAccessedStateWithAddress,
  ): Promise<PrefixedHexString | null> {
    const { address, type } = accessedState

    switch (type) {
      case BinaryTreeAccessedStateType.BasicData: {
        if (this._caches === undefined) {
          const accountData = await this.getAccount(address)
          if (accountData === undefined) {
            return null
          }
          const basicDataBytes = encodeBinaryTreeLeafBasicData(
            await this.hydrateAccount(address, accountData),
          )
          return bytesToHex(basicDataBytes)
        } else {
          const encodedAccount = this._caches?.account?.get(address)?.accountRLP
          if (encodedAccount === undefined) {
            return null
          }
          const basicDataBytes = encodeBinaryTreeLeafBasicData(
            await this.hydrateAccount(address, createPartialAccountFromRLP(encodedAccount)),
          )
          return bytesToHex(basicDataBytes)
        }
      }

      case BinaryTreeAccessedStateType.CodeHash: {
        if (this._caches === undefined) {
          const accountData = await this.getAccount(address)
          if (accountData === undefined) {
            return null
          }

          return bytesToHex((await this.hydrateAccount(address, accountData)).codeHash)
        } else {
          const encodedAccount = this._caches?.account?.get(address)?.accountRLP
          if (encodedAccount === undefined) {
            return null
          }
          return bytesToHex(
            (await this.hydrateAccount(address, createPartialAccountFromRLP(encodedAccount)))
              .codeHash,
          )
        }
      }

      case BinaryTreeAccessedStateType.Code: {
        const { codeOffset } = accessedState
        let code: Uint8Array | undefined | null = null
        if (this._caches === undefined) {
          code = await this.getCode(address)
          if (code === undefined) {
            return null
          }
        } else {
          code = this._caches?.code?.get(address)?.code
          if (code === undefined) {
            return null
          }
        }

        // we can only compare the actual code because to compare the first byte would
        // be very tricky and impossible in certain scenarios like when the previous code chunk
        // was not accessed and hence not even provided in the witness
        // We are left-padding with two zeroes to get a 32-byte length, but these bytes should not be considered reliable
        return bytesToHex(
          setLengthLeft(
            setLengthRight(
              code.slice(codeOffset, codeOffset + BINARY_TREE_CODE_CHUNK_SIZE),
              BINARY_TREE_CODE_CHUNK_SIZE,
            ),
            BINARY_TREE_CODE_CHUNK_SIZE + 1,
          ),
        )
      }

      case BinaryTreeAccessedStateType.Storage: {
        const { slot } = accessedState
        const key = setLengthLeft(bigIntToBytes(slot), 32)
        let storage: Uint8Array | undefined | null = null
        if (this._caches === undefined) {
          storage = await this.getStorage(address, key)
          if (storage === undefined) {
            return null
          }
        } else {
          storage = this._caches?.storage?.get(address, key)
        }
        if (storage === undefined) {
          return null
        }
        return bytesToHex(setLengthLeft(storage, 32))
      }
    }
  }

  // Verifies that the witness post-state matches the computed post-state
  async verifyBinaryTreePostState(
    accessWitness: BinaryTreeAccessWitnessInterface,
  ): Promise<boolean> {
    // track what all chunks were accessed so as to compare in the end if any chunks were missed
    // in access while comparing against the provided poststate in the execution witness
    const accessedChunks = new Map<string, boolean>()
    // switch to false if postVerify fails
    let postFailures = 0

    for (const accessedState of accessWitness?.accesses() ?? []) {
      const { address, type } = accessedState
      let extraMeta = ''
      if (accessedState.type === BinaryTreeAccessedStateType.Code) {
        extraMeta = `codeOffset=${accessedState.codeOffset}`
      } else if (accessedState.type === BinaryTreeAccessedStateType.Storage) {
        extraMeta = `slot=${accessedState.slot}`
      }

      const { chunkKey } = accessedState
      accessedChunks.set(chunkKey, true)
      let computedValue: PrefixedHexString | null | undefined =
        await this.getComputedValue(accessedState)
      if (computedValue === undefined) {
        this.DEBUG &&
          this._debug(
            `Missing computed value for address=${address} type=${type} ${extraMeta} chunkKey=${chunkKey}`,
          )
        postFailures++
        continue
      }

      let canonicalValue: PrefixedHexString | null | undefined = this._postState[chunkKey]

      if (canonicalValue === undefined) {
        this.DEBUG &&
          this._debug(
            `Block accesses missing from postState for address=${address} type=${type} ${extraMeta} chunkKey=${chunkKey}`,
          )
        postFailures++
        continue
      }

      // if the access type is code, then we can't match the first byte because since the computed value
      // doesn't has the first byte for push data since previous chunk code itself might not be available
      if (accessedState.type === BinaryTreeAccessedStateType.Code) {
        computedValue = computedValue !== null ? `0x${computedValue.slice(4)}` : null
        canonicalValue = canonicalValue !== null ? `0x${canonicalValue.slice(4)}` : null
      } else if (
        accessedState.type === BinaryTreeAccessedStateType.Storage &&
        canonicalValue === null &&
        computedValue === ZEROVALUE
      ) {
        canonicalValue = ZEROVALUE
      }

      this._debug(`computed ${computedValue} canonical ${canonicalValue}`)
      if (computedValue !== canonicalValue) {
        if (type === BinaryTreeAccessedStateType.BasicData) {
          this.DEBUG &&
            this._debug(
              `canonical value: `,
              canonicalValue === null
                ? null
                : decodeBinaryTreeLeafBasicData(hexToBytes(canonicalValue)),
            )
          this.DEBUG &&
            this._debug(
              `computed value: `,
              computedValue === null
                ? null
                : decodeBinaryTreeLeafBasicData(hexToBytes(computedValue)),
            )
        }
        this.DEBUG &&
          this._debug(
            `Block accesses mismatch address=${address} type=${type} ${extraMeta} chunkKey=${chunkKey}`,
          )
        this.DEBUG && this._debug(`expected=${canonicalValue}`)
        this.DEBUG && this._debug(`computed=${computedValue}`)
        postFailures++
      }
    }

    for (const canChunkKey of Object.keys(this._postState)) {
      if (accessedChunks.get(canChunkKey) === undefined) {
        this.DEBUG && this._debug(`Missing chunk access for canChunkKey=${canChunkKey}`)
        postFailures++
      }
    }

    const verifyPassed = postFailures === 0
    this.DEBUG &&
      this._debug(
        `verifyBinaryTreePostState verifyPassed=${verifyPassed} postFailures=${postFailures}`,
      )

    return verifyPassed
  }

  async getStateRoot(): Promise<Uint8Array> {
    return this.withStateLock(async () => {
      await this.flushCaches()
      return Uint8Array.from(this._tree.root())
    })
  }

  setStateRoot(stateRoot: Uint8Array, clearCache = true): Promise<void> {
    const root = Uint8Array.from(stateRoot)
    return this.withStateLock(async () => {
      if (this._checkpointCount !== 0) {
        throw EthereumJSErrorWithoutCode('Cannot set state root with uncommitted checkpoints')
      }
      // Flushing can advance the current root. Cached values are reusable only
      // if they still belong to the requested root after that flush.
      await this.flushCaches()
      const rootChanged = !equalsBytes(root, this._tree.root())
      this._tree.root(root)
      if (clearCache || rootChanged) this._caches?.clear()
      this.originalStorageCache.clear()
    })
  }
  hasStateRoot(root: Uint8Array): Promise<boolean> {
    return this._tree.checkRoot(root)
  }
  dumpStorage?(_address: Address): Promise<StorageDump> {
    throw EthereumJSErrorWithoutCode('Method not implemented.')
  }
  dumpStorageRange?(_address: Address, _startKey: bigint, _limit: number): Promise<StorageRange> {
    throw EthereumJSErrorWithoutCode('Method not implemented.')
  }
  clearCaches(): void {
    this._caches?.clear()
    this.originalStorageCache.clear()
  }
  shallowCopy(_downlevelCaches?: boolean): StateManagerInterface {
    throw EthereumJSErrorWithoutCode('Method not implemented.')
  }
  async checkChunkWitnessPresent(_address: Address, _codeOffset: number): Promise<boolean> {
    throw EthereumJSErrorWithoutCode('Method not implemented.')
  }
  async generateCanonicalGenesis(genesisState: GenesisState) {
    await this._tree.createRootNode()
    await this.checkpoint()
    for (const addressStr of Object.keys(genesisState) as PrefixedHexString[]) {
      const addrState = genesisState[addressStr]
      let nonce: PrefixedHexString | undefined
      let balance: PrefixedHexString | bigint
      let code: PrefixedHexString | undefined
      let storage: StoragePair[] | undefined = []
      if (Array.isArray(addrState)) {
        ;[balance, code, storage, nonce] = addrState
      } else {
        balance = hexToBigInt(addrState)
        nonce = '0x1'
        code = '0x'
      }
      const address = createAddressFromString(addressStr)
      await this.putAccount(address, new Account())
      const codeBuf = hexToBytes(code ?? '0x')

      const codeHash = this.keccakFunction(codeBuf)

      // Set contract storage
      if (storage !== undefined) {
        for (const [storageKey, valHex] of storage) {
          const val = hexToBytes(valHex)
          if (['0x', '0x00'].includes(bytesToHex(val))) {
            continue
          }
          const key = setLengthLeft(hexToBytes(storageKey), 32)
          await this.putStorage(address, key, val)
        }
      }
      // Put contract code
      await this.putCode(address, codeBuf)

      // Put account data
      const account = createPartialAccount({
        nonce,
        balance,
        codeHash,
        codeSize: codeBuf.byteLength,
      })

      await this.putAccount(address, account)
    }
    await this.commit()
    await this.flush()
  }
  // TODO TRON implement token in rpc state manager
  async tokenIdExists(_tokenId: bigint): Promise<boolean> {
    throw EthereumJSErrorWithoutCode('Method not implemented.')
  }
}
