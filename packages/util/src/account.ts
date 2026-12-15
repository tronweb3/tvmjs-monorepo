import { secp256k1 } from '@noble/curves/secp256k1.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { RLP } from '@tvmjs/rlp'

import {
  bigIntToUnpaddedBytes,
  bytesToBigInt,
  bytesToHex,
  bytesToInt,
  concatBytes,
  equalsBytes,
  intToUnpaddedBytes,
  toBytes,
  utf8ToBytes,
} from './bytes.ts'
import { BIGINT_0, KECCAK256_NULL, KECCAK256_RLP, MAX_INT64, MAX_UINT64 } from './constants.ts'
import { EthereumJSErrorWithoutCode } from './errors.ts'
import { assertIsBytes, assertIsHexString, assertIsString } from './helpers.ts'
import { stripHexPrefix } from './internal.ts'

import type { BigIntLike, BytesLike, NestedUint8Array, PrefixedHexString } from './types.ts'

export interface Key {
  address: Uint8Array
  /** Exact non-negative int64. Numbers must be safe integers. */
  weight: number | bigint
}

export const PermissionType = {
  Owner: 0,
  Witness: 1,
  Active: 2,
} as const

export type PermissionType = (typeof PermissionType)[keyof typeof PermissionType]

export interface Permission {
  type: PermissionType
  id: number
  permissionName: string
  /** Exact non-negative int64. Numbers must be safe integers. */
  threshold: number | bigint
  parentId: number
  operations: BytesLike
  keys: Key[]
}

function keysToRlp(keys: Key[]) {
  return keys.map((ele) => [ele.address, permissionInteger(ele.weight)])
}

function permissionInteger(value: number | bigint): bigint {
  if (typeof value !== 'bigint' && !Number.isSafeInteger(value)) {
    throw EthereumJSErrorWithoutCode('Permission values must be bigint or safe integer numbers')
  }
  const exact = BigInt(value)
  if (exact < 0n || exact > MAX_INT64) {
    throw EthereumJSErrorWithoutCode('Permission values must fit a non-negative int64')
  }
  return exact
}

function permissionIndexInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw EthereumJSErrorWithoutCode(
      'Permission metadata integers must be non-negative safe integers',
    )
  }
  return value
}

function validatePermissions(permissions: Permission[]): void {
  for (const permission of permissions) {
    permissionIndexInteger(permission.type)
    permissionIndexInteger(permission.id)
    permissionIndexInteger(permission.parentId)
    permissionInteger(permission.threshold)
    for (const key of permission.keys) permissionInteger(key.weight)
  }
}

// Keep the historical number representation when exact; larger int64s require bigint.
function permissionIntegerFromRlp(bytes: Uint8Array): number | bigint {
  const value = permissionInteger(bytesToBigInt(bytes))
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value
}

export const DEFAULT_TRON_ACTIVE_OPERATIONS =
  '7fff1fc0033ec30f000000000000000000000000000000000000000000000000'

/** Default owner/active permissions for a newly created normal TRON account. */
export function createDefaultTronPermissions(address: Uint8Array): Permission[] {
  if (address.length !== 20) {
    throw EthereumJSErrorWithoutCode('Default permission address must have a length of 20')
  }
  return [PermissionType.Owner, PermissionType.Active].map((type) => ({
    type,
    id: type === PermissionType.Owner ? 0 : 2,
    permissionName: type === PermissionType.Owner ? 'owner' : 'active',
    threshold: 1,
    parentId: 0,
    operations:
      type === PermissionType.Owner
        ? new Uint8Array()
        : toBytes(`0x${DEFAULT_TRON_ACTIVE_OPERATIONS}`),
    keys: [{ address: Uint8Array.from(address), weight: 1 }],
  }))
}

function permissionToRlp(permission: Permission) {
  return [
    permissionIndexInteger(permission.type),
    permissionIndexInteger(permission.id),
    utf8ToBytes(permission.permissionName),
    permissionInteger(permission.threshold),
    permissionIndexInteger(permission.parentId),
    permission.operations,
    keysToRlp(permission.keys),
  ]
}

function keysFromRlp(arr: any[]): Key[] {
  return arr.map((ele: any[]) => {
    return {
      address: ele[0],
      weight: permissionIntegerFromRlp(ele[1]),
    }
  })
}

function permissionFromRlp(arr: any[]): Permission {
  return {
    type: bytesToInt(arr[0]) as PermissionType,
    id: bytesToInt(arr[1]),
    permissionName: new TextDecoder().decode(arr[2]),
    threshold: permissionIntegerFromRlp(arr[3]),
    parentId: bytesToInt(arr[4]),
    operations: arr[5],
    keys: keysFromRlp(arr[6]),
  }
}

export interface AccountData {
  nonce?: BigIntLike
  balance?: BigIntLike
  storageRoot?: BytesLike
  codeHash?: BytesLike
  asset?: AssetBalances
  activePermissions?: Permission[]
}

/**
 * TRC-10 token ID input. Numbers must be safe integers; use `bigint` for IDs
 * above `Number.MAX_SAFE_INTEGER`.
 */
export type TokenIdLike = bigint | number

/**
 * TRC-10 balances keyed by the canonical decimal string of the token ID, see
 * {@link tokenIdToKey}. String keys keep IDs above `2^53 - 1` exact.
 */
export type AssetBalances = { [tokenId: string]: bigint }

const CANONICAL_TOKEN_ID_KEY = /^(?:0|[1-9][0-9]*)$/

/**
 * Converts a TRC-10 token ID into its canonical {@link AssetBalances} key.
 * @throws if the ID is negative, not an integer, or a `number` outside the safe integer range
 */
export function tokenIdToKey(tokenId: TokenIdLike): string {
  let id: bigint
  if (typeof tokenId === 'bigint') {
    id = tokenId
  } else if (typeof tokenId === 'number' && Number.isSafeInteger(tokenId)) {
    id = BigInt(tokenId)
  } else if (typeof tokenId === 'number') {
    throw EthereumJSErrorWithoutCode(
      `Token ID ${tokenId} is not a safe integer; pass TRC-10 token IDs as bigint`,
    )
  } else {
    throw EthereumJSErrorWithoutCode(
      `Token ID must be a bigint or a safe integer number, received ${typeof tokenId}`,
    )
  }
  if (id < BIGINT_0) {
    throw EthereumJSErrorWithoutCode(`Token ID cannot be negative, received ${id}`)
  }
  return id.toString(10)
}

/**
 * Parses a canonical {@link AssetBalances} key back into the TRC-10 token ID.
 * @throws if the key is not a canonical decimal string
 */
export function tokenIdFromKey(key: string): bigint {
  if (typeof key !== 'string' || !CANONICAL_TOKEN_ID_KEY.test(key)) {
    throw EthereumJSErrorWithoutCode(
      `Invalid TRC-10 token ID key ${JSON.stringify(key)}; expected a canonical decimal string`,
    )
  }
  return BigInt(key)
}

function compareTokenIdKeys(a: string, b: string): number {
  const left = tokenIdFromKey(a)
  const right = tokenIdFromKey(b)
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function validateAssetBalances(asset: AssetBalances): void {
  for (const [key, balance] of Object.entries(asset)) {
    tokenIdFromKey(key)
    if (typeof balance !== 'bigint') {
      throw EthereumJSErrorWithoutCode(`TRC-10 balance for token ID ${key} must be a bigint`)
    }
    if (balance < BIGINT_0) {
      throw EthereumJSErrorWithoutCode(`TRC-10 balance for token ID ${key} must not be negative`)
    }
  }
}

export interface PartialAccountData {
  nonce?: BigIntLike | null
  balance?: BigIntLike | null
  storageRoot?: BytesLike | null
  codeHash?: BytesLike | null
  codeSize?: BigIntLike | null
  version?: BigIntLike | null
}

export type AccountBodyBytes = [Uint8Array, Uint8Array, Uint8Array, Uint8Array]

/**
 * Handles the null indicator for RLP encoded accounts
 * @returns {null} is the null indicator is 0
 * @returns The unchanged value is the null indicator is 1
 * @throws if the null indicator is > 1
 * @throws if the length of values is < 2
 * @param value The value to convert
 * @returns The converted value
 */
function handleNullIndicator(values: NestedUint8Array | Uint8Array): Uint8Array | null {
  // Needed if some values are not provided to the array (e.g. partial account RLP)
  if (values[0] === undefined) {
    return null
  }

  const nullIndicator = bytesToInt(values[0] as Uint8Array)

  if (nullIndicator === 0) {
    return null
  }
  if (nullIndicator > 1) {
    throw EthereumJSErrorWithoutCode(`Invalid isNullIndicator=${nullIndicator}`)
  }
  if (values.length < 2) {
    throw EthereumJSErrorWithoutCode(`Invalid values length=${values.length}`)
  }
  return values[1] as Uint8Array
}

/**
 * Account class to load and maintain the  basic account objects.
 * Supports partial loading and access required for stateless with null
 * as the placeholder.
 *
 * Note: passing undefined in constructor is different from null
 * While undefined leads to default assignment, null is retained
 * to track the information not available/loaded because of partial
 * witness access
 */
export class Account {
  _nonce: bigint | null = null
  _balance: bigint | null = null
  _storageRoot: Uint8Array | null = null
  _codeHash: Uint8Array | null = null
  // codeSize and version is separately stored in VKT
  _codeSize: number | null = null
  _version: number | null = null
  _asset: AssetBalances | null = null
  _activePermissions: Permission[] | null = null

  get version() {
    if (this._version !== null) {
      return this._version
    } else {
      throw Error(`version=${this._version} not loaded`)
    }
  }
  set version(_version: number) {
    this._version = _version
  }

  get nonce() {
    if (this._nonce !== null) {
      return this._nonce
    } else {
      throw Error(`nonce=${this._nonce} not loaded`)
    }
  }
  set nonce(_nonce: bigint) {
    this._nonce = _nonce
  }

  get balance() {
    if (this._balance !== null) {
      return this._balance
    } else {
      throw Error(`balance=${this._balance} not loaded`)
    }
  }
  set balance(_balance: bigint) {
    this._balance = _balance
  }

  get storageRoot() {
    if (this._storageRoot !== null) {
      return this._storageRoot
    } else {
      throw Error(`storageRoot=${this._storageRoot} not loaded`)
    }
  }
  set storageRoot(_storageRoot: Uint8Array) {
    this._storageRoot = _storageRoot
  }

  get codeHash() {
    if (this._codeHash !== null) {
      return this._codeHash
    } else {
      throw Error(`codeHash=${this._codeHash} not loaded`)
    }
  }
  set codeHash(_codeHash: Uint8Array) {
    this._codeHash = _codeHash
  }

  get codeSize() {
    if (this._codeSize !== null) {
      return this._codeSize
    } else {
      throw Error(`codeSize=${this._codeSize} not loaded`)
    }
  }
  set codeSize(_codeSize: number) {
    this._codeSize = _codeSize
  }

  get asset(): AssetBalances {
    if (this._asset !== null) {
      return this._asset
    } else {
      throw Error(`asset=${this._asset} not loaded`)
    }
  }
  set asset(_asset: AssetBalances | null) {
    if (_asset !== null) validateAssetBalances(_asset)
    this._asset = _asset
  }

  /**
   * Returns the TRC-10 balance for a token ID, or zero when the account holds none.
   * @param tokenId Token ID as `bigint`, or a safe integer `number`
   */
  getTokenBalance(tokenId: TokenIdLike): bigint {
    if (this._asset === null) {
      throw Error(`asset=${this._asset} not loaded`)
    }
    return this._asset[tokenIdToKey(tokenId)] ?? BIGINT_0
  }

  get activePermissions(): Permission[] {
    if (this._activePermissions !== null) {
      return this._activePermissions
    } else {
      throw Error(`activePermissions=${this._activePermissions} not loaded`)
    }
  }
  set activePermissions(_activePermissions: Permission[] | null) {
    if (_activePermissions !== null) validatePermissions(_activePermissions)
    this._activePermissions = _activePermissions
  }

  updatePermissions({ activePermissions }: { activePermissions: Permission[] }): void {
    validatePermissions(activePermissions)
    this._activePermissions = activePermissions
  }

  getPermissionById(id: number): Permission | null {
    if (this._activePermissions === null) {
      throw Error(`activePermissions=${this._activePermissions} not loaded`)
    }
    for (const permission of this._activePermissions) {
      if (permission.id === id) {
        return permission
      }
    }
    return null
  }

  /**
   * This constructor assigns and validates the values.
   * It is not recommended to use this constructor directly. Instead use the static
   * factory methods to assist in creating an Account from varying data types.
   * undefined get assigned with the defaults, but null args are retained as is
   * @deprecated
   */
  constructor(
    nonce: bigint | null = BIGINT_0,
    balance: bigint | null = BIGINT_0,
    storageRoot: Uint8Array | null = KECCAK256_RLP,
    codeHash: Uint8Array | null = KECCAK256_NULL,
    codeSize: number | null = 0,
    version: number | null = 0,
    asset: AssetBalances | null = {},
    activePermissions: Permission[] | null = [],
  ) {
    this._nonce = nonce
    this._balance = balance
    this._storageRoot = storageRoot
    this._codeHash = codeHash
    this._asset = asset
    this._activePermissions = activePermissions

    if (codeSize === null && codeHash !== null && !this.isContract()) {
      codeSize = 0
    }
    this._codeSize = codeSize
    this._version = version

    this._validate()
  }

  private _validate() {
    if (this._nonce !== null && this._nonce < BIGINT_0) {
      throw EthereumJSErrorWithoutCode('nonce must be greater than zero')
    }
    if (this._balance !== null && this._balance < BIGINT_0) {
      throw EthereumJSErrorWithoutCode('balance must be greater than zero')
    }
    if (this._storageRoot !== null && this._storageRoot.length !== 32) {
      throw EthereumJSErrorWithoutCode('storageRoot must have a length of 32')
    }
    if (this._codeHash !== null && this._codeHash.length !== 32) {
      throw EthereumJSErrorWithoutCode('codeHash must have a length of 32')
    }
    if (this._codeSize !== null && this._codeSize < BIGINT_0) {
      throw EthereumJSErrorWithoutCode('codeSize must be greater than zero')
    }
    if (this._asset !== null) {
      validateAssetBalances(this._asset)
    }
    if (this._activePermissions !== null) validatePermissions(this._activePermissions)
  }

  /**
   * Returns an array of Uint8Arrays of the raw bytes for the account, in order.
   * TRC-10 assets are encoded as `[id, balance, id, balance, ...]` in ascending
   * numeric token ID order.
   */
  raw(): Uint8Array[] {
    const assetBalances = this.asset
    // Nested RLP items; typed as `any` like the permission list so the return type stays unchanged.
    const asset: any = []
    for (const key of Object.keys(assetBalances).sort(compareTokenIdKeys)) {
      asset.push(
        bigIntToUnpaddedBytes(tokenIdFromKey(key)),
        bigIntToUnpaddedBytes(assetBalances[key]),
      )
    }
    const activePermissions = (this.activePermissions ?? []).map((ele) => permissionToRlp(ele))
    return [
      bigIntToUnpaddedBytes(this.nonce),
      bigIntToUnpaddedBytes(this.balance),
      this.storageRoot,
      this.codeHash,
      asset,
      activePermissions,
    ]
  }

  /**
   * Returns the RLP serialization of the account as a `Uint8Array`.
   */
  serialize(): Uint8Array {
    return RLP.encode(this.raw())
  }

  serializeWithPartialInfo(): Uint8Array {
    const partialData = []
    const zeroEncoded = intToUnpaddedBytes(0)
    const oneEncoded = intToUnpaddedBytes(1)

    if (this._nonce !== null) {
      partialData.push([oneEncoded, bigIntToUnpaddedBytes(this._nonce)])
    } else {
      partialData.push([zeroEncoded])
    }

    if (this._balance !== null) {
      partialData.push([oneEncoded, bigIntToUnpaddedBytes(this._balance)])
    } else {
      partialData.push([zeroEncoded])
    }

    if (this._storageRoot !== null) {
      partialData.push([oneEncoded, this._storageRoot])
    } else {
      partialData.push([zeroEncoded])
    }

    if (this._codeHash !== null) {
      partialData.push([oneEncoded, this._codeHash])
    } else {
      partialData.push([zeroEncoded])
    }

    if (this._codeSize !== null) {
      partialData.push([oneEncoded, intToUnpaddedBytes(this._codeSize)])
    } else {
      partialData.push([zeroEncoded])
    }

    if (this._version !== null) {
      partialData.push([oneEncoded, intToUnpaddedBytes(this._version)])
    } else {
      partialData.push([zeroEncoded])
    }

    return RLP.encode(partialData)
  }

  /**
   * Returns a `Boolean` determining if the account is a contract.
   */
  isContract(): boolean {
    if (this._codeHash === null && this._codeSize === null) {
      throw Error(`Insufficient data as codeHash=null and codeSize=null`)
    }
    return (
      (this._codeHash !== null && !equalsBytes(this._codeHash, KECCAK256_NULL)) ||
      (this._codeSize !== null && this._codeSize !== 0)
    )
  }

  /**
   * Returns a `Boolean` determining if the account is empty complying to the definition of
   * account emptiness in [EIP-161](https://eips.ethereum.org/EIPS/eip-161):
   * "An account is considered empty when it has no code and zero nonce and zero balance."
   */
  isEmpty(): boolean {
    // helpful for determination in partial accounts
    if (
      (this._balance !== null && this.balance !== BIGINT_0) ||
      (this._nonce !== null && this.nonce !== BIGINT_0) ||
      (this._codeHash !== null && !equalsBytes(this.codeHash, KECCAK256_NULL)) ||
      (this._asset !== null &&
        Object.keys(this.asset || {}).some(
          (tokenId: string) => this._asset?.[tokenId] !== BIGINT_0,
        ))
    ) {
      return false
    }

    return (
      this.balance === BIGINT_0 &&
      this.nonce === BIGINT_0 &&
      equalsBytes(this.codeHash, KECCAK256_NULL) &&
      Object.keys(this.asset || {}).every((tokenId: string) => this._asset?.[tokenId] === BIGINT_0)
    )
  }
}

// Account constructors

export function createAccount(accountData: AccountData) {
  const { nonce, balance, storageRoot, codeHash, asset, activePermissions } = accountData
  if (nonce === null || balance === null || storageRoot === null || codeHash === null) {
    throw Error(`Partial fields not supported in fromAccountData`)
  }

  return new Account(
    nonce !== undefined ? bytesToBigInt(toBytes(nonce)) : undefined,
    balance !== undefined ? bytesToBigInt(toBytes(balance)) : undefined,
    storageRoot !== undefined ? toBytes(storageRoot) : undefined,
    codeHash !== undefined ? toBytes(codeHash) : undefined,
    0,
    0,
    asset !== undefined && asset !== null ? asset : undefined,
    activePermissions !== undefined && activePermissions !== null ? activePermissions : undefined,
  )
}

export function createAccountFromBytesArray(values: Uint8Array[]) {
  const [nonce, balance, storageRoot, codeHash, assetArr = [], activePermissionArr = []] = values
  const asset: AssetBalances = {}

  for (let i = 0; i < assetArr.length; i++) {
    const tokenId = assetArr[i] as unknown as Uint8Array
    const tokenValue = assetArr[++i] as unknown as Uint8Array
    // Decode with bigint precision; Number() would merge IDs above 2^53 - 1.
    asset[bytesToBigInt(tokenId).toString(10)] = bytesToBigInt(tokenValue)
  }

  const activePermissions: Permission[] = []
  for (let i = 0; i < activePermissionArr.length; ++i) {
    const perm = activePermissionArr[i] as unknown as Uint8Array[]
    activePermissions.push(permissionFromRlp(perm))
  }

  return new Account(
    bytesToBigInt(nonce),
    bytesToBigInt(balance),
    storageRoot,
    codeHash,
    0,
    0,
    asset,
    activePermissions,
  )
}

export function createPartialAccount(partialAccountData: PartialAccountData) {
  const { nonce, balance, storageRoot, codeHash, codeSize, version } = partialAccountData

  if (
    nonce === null &&
    balance === null &&
    storageRoot === null &&
    codeHash === null &&
    codeSize === null &&
    version === null
  ) {
    throw Error(`All partial fields null`)
  }

  return new Account(
    nonce !== undefined && nonce !== null ? bytesToBigInt(toBytes(nonce)) : nonce,
    balance !== undefined && balance !== null ? bytesToBigInt(toBytes(balance)) : balance,
    storageRoot !== undefined && storageRoot !== null ? toBytes(storageRoot) : storageRoot,
    codeHash !== undefined && codeHash !== null ? toBytes(codeHash) : codeHash,
    codeSize !== undefined && codeSize !== null ? bytesToInt(toBytes(codeSize)) : codeSize,
    version !== undefined && version !== null ? bytesToInt(toBytes(version)) : version,
  )
}

export function createAccountFromRLP(serialized: Uint8Array) {
  const values = RLP.decode(serialized) as Uint8Array[]

  if (!Array.isArray(values)) {
    throw EthereumJSErrorWithoutCode('Invalid serialized account input. Must be array')
  }

  return createAccountFromBytesArray(values)
}

export function createPartialAccountFromRLP(serialized: Uint8Array) {
  const values = RLP.decode(serialized)

  if (!Array.isArray(values)) {
    throw EthereumJSErrorWithoutCode('Invalid serialized account input. Must be array')
  }

  for (const value of values) {
    // Ensure that each array item is an array
    if (!Array.isArray(value)) {
      throw EthereumJSErrorWithoutCode('Invalid partial encoding. Each item must be an array')
    }
  }

  const [nonceRaw, balanceRaw, storageRoot, codeHash, codeSizeRaw, versionRaw] =
    values.map(handleNullIndicator)

  const nonce = nonceRaw === null ? null : bytesToBigInt(nonceRaw)
  const balance = balanceRaw === null ? null : bytesToBigInt(balanceRaw)
  const codeSize = codeSizeRaw === null ? null : bytesToInt(codeSizeRaw)
  const version = versionRaw === null ? null : bytesToInt(versionRaw)

  return createPartialAccount({ balance, nonce, storageRoot, codeHash, codeSize, version })
}

/**
 * Checks if the address is a valid. Accepts checksummed addresses too.
 */
export const isValidAddress = function (hexAddress: string): hexAddress is PrefixedHexString {
  try {
    assertIsString(hexAddress)
  } catch {
    return false
  }

  return /^0x[0-9a-fA-F]{40}$/.test(hexAddress)
}

/**
 * Returns a checksummed address.
 *
 * If an eip1191ChainId is provided, the chainId will be included in the checksum calculation. This
 * has the effect of checksummed addresses for one chain having invalid checksums for others.
 * For more details see [EIP-1191](https://eips.ethereum.org/EIPS/eip-1191).
 *
 * WARNING: Checksums with and without the chainId will differ and the EIP-1191 checksum is not
 * backwards compatible to the original widely adopted checksum format standard introduced in
 * [EIP-55](https://eips.ethereum.org/EIPS/eip-55), so this will break in existing applications.
 * Usage of this EIP is therefore discouraged unless you have a very targeted use case.
 */
export const toChecksumAddress = function (
  hexAddress: string,
  eip1191ChainId?: BigIntLike,
): PrefixedHexString {
  assertIsHexString(hexAddress)
  const address = stripHexPrefix(hexAddress).toLowerCase()

  let prefix = ''
  if (eip1191ChainId !== undefined) {
    const chainId = bytesToBigInt(toBytes(eip1191ChainId))
    prefix = chainId.toString() + '0x'
  }

  const bytes = utf8ToBytes(prefix + address)
  const hash = bytesToHex(keccak_256(bytes)).slice(2)
  let ret = ''

  for (let i = 0; i < address.length; i++) {
    if (parseInt(hash[i], 16) >= 8) {
      ret += address[i].toUpperCase()
    } else {
      ret += address[i]
    }
  }

  return `0x${ret}`
}

/**
 * Checks if the address is a valid checksummed address.
 *
 * See toChecksumAddress' documentation for details about the eip1191ChainId parameter.
 */
export const isValidChecksumAddress = function (
  hexAddress: string,
  eip1191ChainId?: BigIntLike,
): boolean {
  return isValidAddress(hexAddress) && toChecksumAddress(hexAddress, eip1191ChainId) === hexAddress
}

/**
 * Generates an address of a newly created contract.
 * @param from The address which is creating this new address
 * @param nonce The nonce of the from account
 */
export const generateAddress = function (from: Uint8Array, nonce: Uint8Array): Uint8Array {
  assertIsBytes(from)
  assertIsBytes(nonce)

  if (bytesToBigInt(nonce) === BIGINT_0) {
    // in RLP we want to encode null in the case of zero nonce
    // read the RLP documentation for an answer if you dare
    return keccak_256(RLP.encode([from, Uint8Array.from([])])).subarray(-20)
  }

  // Only take the lower 160bits of the hash
  return keccak_256(RLP.encode([from, nonce])).subarray(-20)
}

/**
 * Generates the address for a contract created by the TRON CREATE opcode.
 *
 * java-tron derives internal CREATE addresses from the root transaction ID and
 * the transaction-wide internal nonce, encoded like Guava's `Longs.toByteArray`.
 * This is intentionally separate from {@link generateAddress}, which retains
 * Ethereum's RLP-based address derivation.
 *
 * @param rootTransactionId The 32-byte TRON root transaction ID
 * @param nonce The transaction-wide internal nonce
 */
export const generateTronCreateAddress = function (
  rootTransactionId: Uint8Array,
  nonce: bigint,
): Uint8Array {
  assertIsBytes(rootTransactionId)
  if (rootTransactionId.length !== 32) {
    throw EthereumJSErrorWithoutCode('Expected rootTransactionId to be of length 32')
  }
  if (nonce < BIGINT_0 || nonce > MAX_UINT64) {
    throw EthereumJSErrorWithoutCode('Expected nonce to fit in an unsigned 64-bit integer')
  }

  const nonceBytes = new Uint8Array(8)
  let remaining = nonce
  for (let i = nonceBytes.length - 1; i >= 0; i--) {
    nonceBytes[i] = Number(remaining & 0xffn)
    remaining >>= 8n
  }

  return keccak_256(concatBytes(rootTransactionId, nonceBytes)).subarray(-20)
}

/**
 * Generates the address for a contract deployed by a TRON transaction.
 *
 * java-tron hashes the 32-byte transaction ID followed by the owner's
 * 21-byte TRON address (`0x41 || address`) and keeps the low 20 bytes.
 * This differs from both Ethereum's RLP derivation and TRON internal CREATE.
 *
 * @param transactionId The 32-byte TRON transaction ID
 * @param ownerAddress The owner's 20-byte EVM address
 */
export const generateTronContractAddress = function (
  transactionId: Uint8Array,
  ownerAddress: Uint8Array,
): Uint8Array {
  assertIsBytes(transactionId)
  assertIsBytes(ownerAddress)
  if (transactionId.length !== 32) {
    throw EthereumJSErrorWithoutCode('Expected transactionId to be of length 32')
  }
  if (ownerAddress.length !== 20) {
    throw EthereumJSErrorWithoutCode('Expected ownerAddress to be of length 20')
  }

  const tronOwnerAddress = concatBytes(Uint8Array.of(0x41), ownerAddress)
  return keccak_256(concatBytes(transactionId, tronOwnerAddress)).subarray(-20)
}

function generateAddress2WithPrefix(
  prefix: number,
  from: Uint8Array,
  salt: Uint8Array,
  initCode: Uint8Array,
): Uint8Array {
  assertIsBytes(from)
  assertIsBytes(salt)
  assertIsBytes(initCode)

  if (from.length !== 20) {
    throw EthereumJSErrorWithoutCode('Expected from to be of length 20')
  }
  if (salt.length !== 32) {
    throw EthereumJSErrorWithoutCode('Expected salt to be of length 32')
  }

  const address = keccak_256(concatBytes(Uint8Array.of(prefix), from, salt, keccak_256(initCode)))

  return address.subarray(-20)
}

/**
 * Generates an Ethereum EIP-1014 address for a contract created using CREATE2.
 * @param from The address which is creating this new address
 * @param salt A salt
 * @param initCode The init code of the contract being created
 */
export const generateAddress2 = function (
  from: Uint8Array,
  salt: Uint8Array,
  initCode: Uint8Array,
): Uint8Array {
  return generateAddress2WithPrefix(0xff, from, salt, initCode)
}

/**
 * Generates a java-tron-compatible address for a contract created using CREATE2.
 * TRON uses its `0x41` address prefix in the hash preimage instead of EIP-1014's `0xff` marker.
 */
export const generateTronAddress2 = function (
  from: Uint8Array,
  salt: Uint8Array,
  initCode: Uint8Array,
): Uint8Array {
  return generateAddress2WithPrefix(0x41, from, salt, initCode)
}

/**
 * Checks if the private key satisfies the rules of the curve secp256k1.
 */
export const isValidPrivate = function (privateKey: Uint8Array): boolean {
  return secp256k1.utils.isValidSecretKey(privateKey)
}

/**
 * Checks if the public key satisfies the rules of the curve secp256k1
 * and the requirements of Ethereum.
 * @param publicKey The two points of an uncompressed key, unless sanitize is enabled
 * @param sanitize Accept public keys in other formats
 */
export const isValidPublic = function (publicKey: Uint8Array, sanitize: boolean = false): boolean {
  assertIsBytes(publicKey)
  if (publicKey.length === 64) {
    // Convert to SEC1 for secp256k1
    // Automatically checks whether point is on curve
    try {
      secp256k1.Point.fromBytes(concatBytes(Uint8Array.from([4]), publicKey))
      return true
    } catch {
      return false
    }
  }

  if (!sanitize) {
    return false
  }

  try {
    secp256k1.Point.fromBytes(publicKey)
    return true
  } catch {
    return false
  }
}

/**
 * Returns the ethereum address of a given public key.
 * Accepts "Ethereum public keys" and SEC1 encoded keys.
 * @param pubKey The two points of an uncompressed key, unless sanitize is enabled
 * @param sanitize Accept public keys in other formats
 */
export const pubToAddress = function (pubKey: Uint8Array, sanitize: boolean = false): Uint8Array {
  assertIsBytes(pubKey)
  if (sanitize && pubKey.length !== 64) {
    pubKey = secp256k1.Point.fromBytes(pubKey).toBytes(false).slice(1)
  }
  if (pubKey.length !== 64) {
    throw EthereumJSErrorWithoutCode('Expected pubKey to be of length 64')
  }
  // Only take the lower 160bits of the hash
  return keccak_256(pubKey).subarray(-20)
}
export const publicToAddress = pubToAddress

/**
 * Returns the ethereum public key of a given private key.
 * @param privateKey A private key must be 256 bits wide
 */
export const privateToPublic = function (privateKey: Uint8Array): Uint8Array {
  assertIsBytes(privateKey)
  // skip the type flag and use the X, Y points
  return secp256k1.getPublicKey(privateKey, false).slice(1)
}

/**
 * Returns the ethereum address of a given private key.
 * @param privateKey A private key must be 256 bits wide
 */
export const privateToAddress = function (privateKey: Uint8Array): Uint8Array {
  return publicToAddress(privateToPublic(privateKey))
}

/**
 * Converts a public key to the Ethereum format.
 */
export const importPublic = function (publicKey: Uint8Array): Uint8Array {
  assertIsBytes(publicKey)
  if (publicKey.length !== 64) {
    publicKey = secp256k1.Point.fromBytes(publicKey).toBytes(false).slice(1)
  }
  return publicKey
}

/**
 * Returns the zero address.
 */
export const zeroAddress = function (): PrefixedHexString {
  return bytesToHex(new Uint8Array(20))
}

/**
 * Checks if a given address is the zero address.
 */
export const isZeroAddress = function (hexAddress: string): boolean {
  try {
    assertIsString(hexAddress)
  } catch {
    return false
  }

  const zeroAddr = zeroAddress()
  return zeroAddr === hexAddress
}

export function accountBodyFromSlim(body: AccountBodyBytes) {
  const [nonce, balance, storageRoot, codeHash] = body
  return [
    nonce,
    balance,
    storageRoot.length === 0 ? KECCAK256_RLP : storageRoot,
    codeHash.length === 0 ? KECCAK256_NULL : codeHash,
  ]
}

const emptyUint8Arr = new Uint8Array(0)
export function accountBodyToSlim(body: AccountBodyBytes) {
  const [nonce, balance, storageRoot, codeHash] = body
  return [
    nonce,
    balance,
    equalsBytes(storageRoot, KECCAK256_RLP) ? emptyUint8Arr : storageRoot,
    equalsBytes(codeHash, KECCAK256_NULL) ? emptyUint8Arr : codeHash,
  ]
}

/**
 * Converts a slim account (per snap protocol spec) to the RLP encoded version of the account
 * @param body Array of 4 Uint8Array-like items to represent the account
 * @returns RLP encoded version of the account
 */
export function accountBodyToRLP(body: AccountBodyBytes, couldBeSlim = true) {
  const accountBody = couldBeSlim ? accountBodyFromSlim(body) : body
  return RLP.encode(accountBody)
}
