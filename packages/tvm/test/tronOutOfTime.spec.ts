import { sha256 } from '@noble/hashes/sha2.js'
import { Common, TronMainnet } from '@tvmjs/common'
import {
  Address,
  PermissionType,
  bigIntToBytes,
  bytesToHex,
  concatBytes,
  createAccount,
  createAddressFromString,
  generateTronContractAddress,
  hexToBytes,
  setLengthLeft,
  utf8ToBytes,
} from '@tvmjs/util'
import { utils } from 'tronweb'
import { assert, describe, expect, it, vi } from 'vitest'

import { TVMError, TronOutOfTimeError, createTVM, getActivePrecompiles } from '../src/index.ts'

import type { TVMInterface } from '../src/index.ts'

const CALLER = new Address(hexToBytes('0x00000000000000000000000000000000000000ee'))
const OUTER = new Address(hexToBytes('0x00000000000000000000000000000000000000f0'))
const FORWARDER = new Address(hexToBytes('0x00000000000000000000000000000000000000f1'))
const GAS_LIMIT = 1_000_000n

const commonAt = (forkVersion: string) => new Common({ chain: TronMainnet, forkVersion })
const hex = (address: Address) => bytesToHex(address.bytes).slice(2)

/** CALL `target` with no value; copies the outer calldata when `forward` is set. */
const call = (target: Address, forward = false) =>
  forward
    ? `366000600037602060003660006000${'73'}${hex(target)}5af150`
    : `60006000600060006000${'73'}${hex(target)}5af150`

/** STATICCALL precompile `id` with the whole calldata and return its 32-byte output. */
const forwarderTo = (id: number) =>
  hexToBytes(`0x3660006000376020600036600060${id.toString(16).padStart(2, '0')}5afa5060206000f3`)

/** SSTORE slot 0 = 1, CALL the forwarder with the calldata, SSTORE slot 1 = 1. */
const OUTER_CODE = hexToBytes(`0x6001600055${call(FORWARDER, true)}600160015500`)

const ONE = setLengthLeft(new Uint8Array([1]), 32)

async function slot(tvm: TVMInterface, address: Address, index: number) {
  return tvm.stateManager.getStorage(address, setLengthLeft(new Uint8Array([index]), 32))
}

function assertWholeTransactionFailed(
  result: Awaited<ReturnType<TVMInterface['runCall']>>,
  detail: string,
  returnValue = new Uint8Array(),
) {
  const error = result.execResult.exceptionError
  assert.strictEqual(error?.error, TVMError.errorMessages.OUT_OF_TIME)
  assert.strictEqual(error?.detail, detail)
  assert.strictEqual(result.execResult.executionGasUsed, GAS_LIMIT)
  assert.deepEqual(result.execResult.returnValue, returnValue)
  assert.deepEqual(result.execResult.logs, [])
}

/** An account whose active permission (id 2) needs weight 2 from two weight-1 keys. */
async function multiSignInput(
  tvm: TVMInterface,
  signaturesOf: (sign: (key: 1 | 2) => Uint8Array) => Uint8Array[],
): Promise<Uint8Array> {
  const owner = utils.accounts.generateAccount()
  const keys = [utils.accounts.generateAccount(), utils.accounts.generateAccount()]
  const account = createAccount({ nonce: 0, balance: 10000 })
  account.updatePermissions({
    activePermissions: [
      {
        type: PermissionType.Active,
        id: 2,
        permissionName: 'active',
        threshold: 2,
        operations: new Uint8Array(32),
        keys: keys.map((key) => ({
          address: hexToBytes(`0x${key.address.hex.replace(/^41/, '')}`),
          weight: 1,
        })),
        parentId: 0,
      },
    ],
  })
  await tvm.stateManager.putAccount(
    createAddressFromString(`0x${owner.address.hex.replace(/^41/, '')}`),
    account,
  )
  const data = sha256(utf8ToBytes('test'))
  const digest = sha256(
    concatBytes(hexToBytes(`0x${owner.address.hex}`), setLengthLeft(bigIntToBytes(2n), 4), data),
  )
  const sign = (key: 1 | 2) => {
    const signingKey = new utils.ethersUtils.SigningKey(`0x${keys[key - 1].privateKey}`)
    return hexToBytes(utils.ethersUtils.joinSignature(signingKey.sign(digest)) as `0x${string}`)
  }
  const abi = {
    type: 'function',
    name: 'validatemultisign',
    inputs: [
      { name: 'address', type: 'address' },
      { name: 'permissionId', type: 'uint256' },
      { name: 'hash', type: 'bytes32' },
      { name: 'signatures', type: 'bytes[]' },
    ],
  } as const
  return hexToBytes(
    utils.abi.encodeParamsV2ByABI(abi, [
      owner.address.hex,
      2n,
      data,
      signaturesOf(sign),
    ]) as `0x${string}`,
  )
}

/** The same signature with `v` lowered by 27: different bytes, same recovered signer. */
function lowV(signature: Uint8Array): Uint8Array {
  const copy = signature.slice()
  copy[64] -= 27
  return copy
}

describe('java-tron OUT_OF_TIME: whole-transaction failure', () => {
  it('propagates state read failures from the multisign precompile and reverts the caller', async () => {
    const tvm = await createTVM({ common: commonAt('4.7.1') })
    await tvm.stateManager.putCode(OUTER, OUTER_CODE)
    await tvm.stateManager.putCode(FORWARDER, forwarderTo(0x0a))
    const data = await multiSignInput(tvm, (sign) => [sign(1)])
    const owner = new Address(data.slice(12, 32))
    const failure = new Error('test account read failed')
    const read = tvm.stateManager.getAccount.bind(tvm.stateManager)
    const spy = vi.spyOn(tvm.stateManager, 'getAccount').mockImplementation(async (address) => {
      if (address.equals(owner)) throw failure
      return read(address)
    })
    try {
      await expect(
        tvm.runCall({ caller: CALLER, to: OUTER, data, gasLimit: GAS_LIMIT }),
      ).rejects.toBe(failure)
    } finally {
      spy.mockRestore()
    }
    assert.deepEqual(await slot(tvm, OUTER, 0), new Uint8Array())
  })
  it.each([false, true])(
    'fails the entire call from a nested precompile and reverts every frame (profiler=%s)',
    async (enabled) => {
      const tvm = await createTVM({ common: commonAt('4.7.1'), profiler: { enabled } })
      await tvm.stateManager.putCode(OUTER, OUTER_CODE)
      await tvm.stateManager.putCode(FORWARDER, forwarderTo(0x0a))
      const data = await multiSignInput(tvm, (sign) => [sign(1), lowV(sign(1))])

      const result = await tvm.runCall({ caller: CALLER, to: OUTER, data, gasLimit: GAS_LIMIT })

      assertWholeTransactionFailed(result, 'CPU timeout for 0x0a executing')
      assert.deepEqual(await slot(tvm, OUTER, 0), new Uint8Array())
      assert.deepEqual(await slot(tvm, OUTER, 1), new Uint8Array())
    },
  )

  it('leaves the same call untouched before the fork', async () => {
    const tvm = await createTVM({ common: commonAt('4.7.0') })
    await tvm.stateManager.putCode(OUTER, OUTER_CODE)
    await tvm.stateManager.putCode(FORWARDER, forwarderTo(0x0a))
    const data = await multiSignInput(tvm, (sign) => [sign(1), lowV(sign(1))])

    const result = await tvm.runCall({ caller: CALLER, to: OUTER, data, gasLimit: GAS_LIMIT })

    assert.isUndefined(result.execResult.exceptionError)
    assert.deepEqual(await slot(tvm, OUTER, 0), Uint8Array.of(1))
    assert.deepEqual(await slot(tvm, OUTER, 1), Uint8Array.of(1))
  })
})

describe('java-tron OUT_OF_TIME: 0x0a repeated signer', () => {
  it('preserves Java signed-long overflow when a legacy signer is counted twice', async () => {
    const common = commonAt('4.7.0')
    const tvm = await createTVM({ common })
    const data = await multiSignInput(tvm, (sign) => [sign(1), lowV(sign(1))])
    const owner = new Address(data.slice(12, 32))
    const account = (await tvm.stateManager.getAccount(owner))!
    const permission = account.getPermissionById(2)!
    permission.threshold = (1n << 63n) - 1n
    permission.keys[0].weight = permission.threshold - 1n
    permission.keys[1].weight = 1n
    await tvm.stateManager.putAccount(owner, account)
    const result = await getActivePrecompiles(common).get('a'.padStart(40, '0'))!({
      common,
      _TVM: tvm,
      data,
      gasLimit: GAS_LIMIT,
    })
    assert.isUndefined(result.exceptionError)
    assert.strictEqual(result.executionGasUsed, 3000n)
    assert.deepEqual(result.returnValue, new Uint8Array(32))
  })

  const run = async (forkVersion: string, signatures: Parameters<typeof multiSignInput>[1]) => {
    const common = commonAt(forkVersion)
    const tvm = await createTVM({ common })
    const data = await multiSignInput(tvm, signatures)
    const validate = getActivePrecompiles(common).get('000000000000000000000000000000000000000a')!
    return validate({ data, gasLimit: GAS_LIMIT, common, _TVM: tvm })
  }

  it('skips an identical repeated signature', async () => {
    const result = await run('4.8.2.3', (sign) => [sign(1), sign(1)])
    assert.isUndefined(result.exceptionError)
    assert.deepEqual(result.returnValue, new Uint8Array(32))
  })

  it('rejects the same signer under different signature bytes from 4.7.1', async () => {
    await expectOutOfTime(
      run('4.7.1', (sign) => [sign(1), lowV(sign(1))]),
      'CPU timeout for 0x0a executing',
    )
  })

  it('counts the repeated signer twice before 4.7.1', async () => {
    const result = await run('4.7.0', (sign) => [sign(1), lowV(sign(1))])
    assert.deepEqual(result.returnValue, ONE)
  })

  it('still validates two distinct signers', async () => {
    const result = await run('4.8.2.3', (sign) => [sign(1), sign(2)])
    assert.deepEqual(result.returnValue, ONE)
  })
})

describe('java-tron OUT_OF_TIME: MODEXP oversized exponent', () => {
  /** baseLen 0, expLen `expLen`, modLen 0 and no further data. */
  const input = (expLen: number) =>
    concatBytes(
      new Uint8Array(32),
      setLengthLeft(bigIntToBytes(BigInt(expLen)), 32),
      new Uint8Array(32),
    )
  const run = async (forkVersion: string, expLen: number) => {
    const common = commonAt(forkVersion)
    const modexp = getActivePrecompiles(common).get('0000000000000000000000000000000000000005')!
    return modexp({
      data: input(expLen),
      gasLimit: GAS_LIMIT,
      common,
      _TVM: await createTVM({ common }),
    })
  }

  it('rejects an exponent longer than 1024 bytes with empty base and modulus from 4.8.1.1', async () => {
    await expectOutOfTime(run('4.8.1.1', 1025), 'CPU timeout for modExp executing')
  })

  it('returns empty output at the 1024-byte boundary and before the fork', async () => {
    for (const [forkVersion, expLen] of [
      ['4.8.2.3', 1024],
      ['4.8.1', 1025],
    ] as const) {
      const result = await run(forkVersion, expLen)
      assert.isUndefined(result.exceptionError)
      assert.deepEqual(result.returnValue, new Uint8Array())
    }
  })

  it('fails the whole call when reached through a contract', async () => {
    const tvm = await createTVM({ common: commonAt('4.8.2.3') })
    await tvm.stateManager.putCode(OUTER, OUTER_CODE)
    await tvm.stateManager.putCode(FORWARDER, forwarderTo(0x05))

    const result = await tvm.runCall({
      caller: CALLER,
      to: OUTER,
      data: input(2048),
      gasLimit: GAS_LIMIT,
    })

    assertWholeTransactionFailed(result, 'CPU timeout for modExp executing')
    assert.deepEqual(await slot(tvm, OUTER, 0), new Uint8Array())
  })
})

describe('java-tron OUT_OF_TIME: SELFDESTRUCT to a self-destructed beneficiary', () => {
  const B = new Address(hexToBytes('0x00000000000000000000000000000000000000b0'))
  const C = new Address(hexToBytes('0x00000000000000000000000000000000000000c0'))
  const X = new Address(hexToBytes('0x00000000000000000000000000000000000000d0'))
  const WRAPPER = new Address(hexToBytes('0x00000000000000000000000000000000000000d1'))
  const selfdestructTo = (beneficiary: Address) => hexToBytes(`0x73${hex(beneficiary)}ff`)

  /** B self-destructs to C, X self-destructs to B; OUTER runs `outer` against them. */
  const setup = async (forkVersion: string, outer: string) => {
    const tvm = await createTVM({ common: commonAt(forkVersion) })
    await tvm.stateManager.putCode(B, selfdestructTo(C))
    await tvm.stateManager.putCode(X, selfdestructTo(B))
    // CALL B, then revert this frame, discarding B's self-destruct.
    await tvm.stateManager.putCode(WRAPPER, hexToBytes(`0x${call(B)}60006000fd`))
    await tvm.stateManager.putCode(OUTER, hexToBytes(`0x6001600055${outer}00`))
    return tvm
  }

  it('fails the whole transaction from 4.8.2.2', async () => {
    const tvm = await setup('4.8.2.2', `${call(B)}${call(X)}`)
    const result = await tvm.runCall({ caller: CALLER, to: OUTER, gasLimit: GAS_LIMIT })

    assertWholeTransactionFailed(
      result,
      'CPU timeout for SELFDESTRUCT with selfdestructed beneficiary',
    )
    assert.deepEqual(await slot(tvm, OUTER, 0), new Uint8Array())
    assert.isNotNull(await tvm.stateManager.getCode(B))
    assert.deepEqual(await tvm.stateManager.getCode(B), selfdestructTo(C))
  })

  it('allows the same sequence before 4.8.2.2', async () => {
    const tvm = await setup('4.8.2.1', `${call(B)}${call(X)}`)
    const result = await tvm.runCall({ caller: CALLER, to: OUTER, gasLimit: GAS_LIMIT })
    assert.isUndefined(result.execResult.exceptionError)
  })

  it('ignores a self-destruct discarded by a reverted frame', async () => {
    const tvm = await setup('4.8.2.3', `${call(WRAPPER)}${call(X)}`)
    const result = await tvm.runCall({ caller: CALLER, to: OUTER, gasLimit: GAS_LIMIT })
    assert.isUndefined(result.execResult.exceptionError)
    assert.deepEqual(await slot(tvm, OUTER, 0), Uint8Array.of(1))
  })
})

async function expectOutOfTime(pending: Promise<unknown> | unknown, message: string) {
  try {
    await pending
  } catch (error) {
    assert.instanceOf(error, TronOutOfTimeError)
    assert.strictEqual((error as Error).message, message)
    return
  }
  assert.fail('expected TronOutOfTimeError')
}

describe('java-tron OUT_OF_TIME: deployment carrying contract hash fields', () => {
  const ROOT_TX = new Uint8Array(32).fill(0xcd)
  // init code returning the 1-byte runtime 0x00
  const RETURNS_STOP = hexToBytes('0x60016000f3')
  const create = async (
    initCode: Uint8Array,
    { forkVersion = '4.8.2.3', contractHashFields = true, gasLimit = GAS_LIMIT } = {},
  ) => {
    const tvm = await createTVM({ common: commonAt(forkVersion) })
    return tvm.runCall({
      caller: CALLER,
      data: initCode,
      gasLimit,
      rootTransactionId: ROOT_TX,
      contractHashFields,
    })
  }

  it('fails a successful deployment as a whole from 4.8.2.2', async () => {
    const result = await create(RETURNS_STOP)
    assertWholeTransactionFailed(result, 'CPU timeout for contract hash fields', Uint8Array.of(0))
    assert.isUndefined(result.createdAddress)
  })

  it.each([
    [true, 1000n, 'CPU timeout'],
    [false, 1000n, 'invalid bytecode deployed'],
    [true, 100n, 'invalid bytecode deployed'],
    [false, 100n, 'invalid bytecode deployed'],
  ] as const)(
    'preserves EF-prefixed RETURN with hash fields=%s and Energy=%s',
    async (contractHashFields, gasLimit, error) => {
      const result = await create(hexToBytes('0x60ef60005360016000f3'), {
        contractHashFields,
        gasLimit,
      })
      assert.strictEqual(result.execResult.exceptionError?.error, error)
      assert.deepEqual(result.execResult.returnValue, Uint8Array.of(0xef))
      assert.strictEqual(result.execResult.executionGasUsed, gasLimit)
    },
  )

  it('rejects empty initcode and rolls back the deployment and its value transfer', async () => {
    const tvm = await createTVM({ common: commonAt('4.8.2.2') })
    const deployed = new Address(generateTronContractAddress(ROOT_TX, CALLER.bytes))
    await tvm.stateManager.putAccount(CALLER, createAccount({ balance: 10n }))

    const result = await tvm.runCall({
      caller: CALLER,
      data: new Uint8Array(),
      gasLimit: GAS_LIMIT,
      rootTransactionId: ROOT_TX,
      value: 7n,
      contractHashFields: true,
    })

    assertWholeTransactionFailed(result, 'CPU timeout for contract hash fields')
    assert.isUndefined(result.createdAddress)
    assert.isUndefined(await tvm.stateManager.getAccount(deployed))
    assert.deepEqual(await tvm.stateManager.getCode(deployed), new Uint8Array())
    assert.strictEqual((await tvm.stateManager.getAccount(CALLER))?.balance, 10n)
    assert.strictEqual((await tvm.stateManager.getAccount(CALLER))?.nonce, 0n)

    // The failed public call must release its flag and checkpoints.
    const retry = await tvm.runCall({
      caller: CALLER,
      data: new Uint8Array(),
      gasLimit: GAS_LIMIT,
      rootTransactionId: ROOT_TX,
      value: 7n,
    })
    assert.isUndefined(retry.execResult.exceptionError)
    assert.strictEqual(retry.execResult.executionGasUsed, 0n)
    assert.strictEqual((await tvm.stateManager.getAccount(deployed))?.balance, 7n)
  })

  it('preserves zero-cost empty deployments before the fork or without hash fields', async () => {
    for (const opts of [{ forkVersion: '4.8.2.1' }, { contractHashFields: false }]) {
      const result = await create(new Uint8Array(), opts)
      assert.isUndefined(result.execResult.exceptionError, JSON.stringify(opts))
      assert.isDefined(result.createdAddress)
      assert.strictEqual(result.execResult.executionGasUsed, 0n)
    }
  })

  it('preserves transfer overflow errors with empty and non-empty initcode', async () => {
    for (const data of [new Uint8Array(), RETURNS_STOP]) {
      const tvm = await createTVM({ common: commonAt('4.8.2.3') })
      const value = 2n ** 256n
      await tvm.stateManager.putAccount(CALLER, createAccount({ balance: value }))
      const result = await tvm.runCall({
        caller: CALLER,
        data,
        gasLimit: GAS_LIMIT,
        rootTransactionId: ROOT_TX,
        value,
        contractHashFields: true,
      })
      assert.strictEqual(
        result.execResult.exceptionError?.error,
        TVMError.errorMessages.VALUE_OVERFLOW,
      )
      assert.strictEqual(result.execResult.executionGasUsed, 0n)
      assert.strictEqual((await tvm.stateManager.getAccount(CALLER))?.balance, value)
    }
  })

  it('overrides a failed constructor, which leaves nothing to pay for the code', async () => {
    const result = await create(hexToBytes('0xfe'))
    assertWholeTransactionFailed(result, 'CPU timeout for contract hash fields')
  })

  it.each([false, true])(
    'keeps constructor revert data beginning with 0xef, hash fields=%s',
    async (contractHashFields) => {
      const result = await create(hexToBytes('0x60ef60005360016000fd'), { contractHashFields })
      assert.strictEqual(result.execResult.exceptionError?.error, TVMError.errorMessages.REVERT)
      assert.deepEqual(result.execResult.returnValue, Uint8Array.of(0xef))
      assert.isTrue(result.execResult.executionGasUsed < GAS_LIMIT)
    },
  )

  it('keeps an unaffordable code deposit as out of energy', async () => {
    // returns 1,000 bytes of code: 200,000 Energy of deposit against a 30,000 limit
    const result = await create(hexToBytes('0x6103e86000f3'), { gasLimit: 30_000n })
    assert.strictEqual(result.execResult.exceptionError?.error, TVMError.errorMessages.OUT_OF_GAS)
    assert.deepEqual(result.execResult.returnValue, new Uint8Array(1_000))
  })

  it('deploys before 4.8.2.2, without the fields, and ignores them for calls', async () => {
    for (const opts of [{ forkVersion: '4.8.2.1' }, { contractHashFields: false }]) {
      const result = await create(RETURNS_STOP, opts)
      assert.isUndefined(result.execResult.exceptionError, JSON.stringify(opts))
      assert.isDefined(result.createdAddress)
    }
    const tvm = await createTVM({ common: commonAt('4.8.2.3') })
    await tvm.stateManager.putCode(OUTER, hexToBytes('0x6001600055'))
    const call = await tvm.runCall({
      caller: CALLER,
      to: OUTER,
      gasLimit: GAS_LIMIT,
      contractHashFields: true,
    })
    assert.isUndefined(call.execResult.exceptionError)
  })
})
