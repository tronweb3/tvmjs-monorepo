import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@tvmjs/util'
import { TronWeb, utils } from 'tronweb'
import { assert, describe, expect, it } from 'vitest'

import { nodeCore } from '../../src/core/nodeAccess.ts'
import { CONTRACT_TYPE } from '../../src/dialect/tron/contractTypes.ts'
import { transactionToPb } from '../../src/dialect/tron/wallet/encode.ts'
import { varint } from '../../src/dialect/tron/wallet/protobufWire.ts'
import { ProtobufParseError } from '../../src/dialect/tron/wallet/types.ts'
import { TronNode } from '../../src/node.ts'
import { TronProvider } from '../../src/provider.ts'
import { field } from '../contractPacket.ts'
import { probeState } from '../stateProbe.ts'

import type { SignedTronTx } from '../../src/dialect/tron/wallet/types.ts'

async function fixture() {
  const node = await TronNode.create()
  const provider = new TronProvider(node)
  const [key, peer] = (await node.admin.accounts()).privateKeys
  const owner = TronWeb.address.fromPrivateKey(key) as string
  const draft = await provider.request({
    method: 'wallet/createtransaction',
    params: {
      owner_address: owner,
      to_address: TronWeb.address.fromPrivateKey(peer) as string,
      amount: 1,
    },
  })
  if ('Error' in draft) throw new Error(draft.Error)
  const signed = utils.crypto.signTransaction(key, draft) as unknown as SignedTronTx
  return { node, provider, key, owner, signed }
}

describe('broadcast signature and protobuf validation', () => {
  it('rejects an overflowing create-account bandwidth charge under P97', async () => {
    const node = await TronNode.create({
      chainParameters: {
        createNewAccountBandwidthRate: Number.MAX_SAFE_INTEGER,
        maxCreateAccountTxSize: 10_000,
      },
      runtime: { common: { activatedProposals: [97] } },
    })
    const provider = new TronProvider(node)
    const [key] = (await node.admin.accounts()).privateKeys
    const recipient = utils.accounts.generateAccount().address.base58
    const draft = await provider.request({
      method: 'wallet/createtransaction',
      params: {
        owner_address: TronWeb.address.fromPrivateKey(key) as string,
        to_address: recipient,
        amount: 1,
        extra_data: 'aa'.repeat(1200),
      },
    })
    if ('Error' in draft) throw new Error(draft.Error)
    const signed = utils.crypto.signTransaction(key, draft) as unknown as SignedTronTx
    const reply = await provider.request({ method: 'wallet/broadcasttransaction', params: signed })
    assert.isFalse(reply.result)
    if (!('code' in reply) || !('message' in reply)) {
      throw new Error('Expected a broadcast rejection')
    }
    assert.strictEqual(reply.code, 'CONTRACT_EXE_ERROR')
    assert.include(TronWeb.toUtf8(String(reply.message)), 'P97 resource calculation exceeds int64')
  })

  it('rejects malformed protobuf strings before admission without changing state', async () => {
    const node = await TronNode.create()
    const provider = new TronProvider(node)
    const before = await probeState(node)
    const invalid = Uint8Array.of(0xff)
    const duplicate = (id: number) => concatBytes(field(id, invalid), field(id, utf8ToBytes('ok')))
    const packet = (type: string, value: Uint8Array) => {
      const url = utf8ToBytes(`type.googleapis.com/protocol.${type}`)
      const parameter = concatBytes(field(1, url), field(2, value))
      const contract = concatBytes(Uint8Array.of(8, CONTRACT_TYPE[type]), field(2, parameter))
      return field(1, field(11, contract))
    }
    const reject = async (bytes: Uint8Array) => {
      await expect(
        provider.request({
          method: 'wallet/broadcasthex',
          params: { transaction: bytesToHex(bytes) },
        }),
      ).rejects.toThrow('Protocol message had invalid UTF-8.')
    }
    await reject(field(1, field(11, field(2, field(1, invalid))))) // Any.type_url
    await reject(field(5, field(14, invalid))) // Transaction.Result.assetIssueID
    await reject(packet('AssetIssueContract', duplicate(41)))
    for (const permission of [2, 3, 4]) {
      await reject(packet('AccountPermissionUpdateContract', field(permission, duplicate(3))))
    }
    const entries = [duplicate(3)]
    for (const param of [4, 5]) {
      entries.push(field(param, duplicate(2)), field(param, duplicate(3)))
    }
    for (const entry of entries) {
      const abi = field(1, entry)
      await reject(packet('CreateSmartContract', field(2, field(3, abi))))
    }
    assert.deepEqual(await probeState(node), before)
  })

  for (const prefix of ['0x', '0X']) {
    it.each([0, 1, 2, 3])(
      `canonicalizes ${prefix} signatures with %s trailing bytes`,
      async (trailing) => {
        const { node, provider, signed } = await fixture()
        const canonical = signed.signature![0].toLowerCase() + 'ab'.repeat(trailing)
        signed.signature = [prefix + canonical.toUpperCase()]
        const before = structuredClone(signed)
        const reply = await provider.request({
          method: 'wallet/broadcasttransaction',
          params: signed,
        })
        assert.isTrue(reply.result, JSON.stringify(reply))
        assert.deepEqual(signed, before)
        const stored = nodeCore(node).txs.get(reply.txid!)!.transaction as SignedTronTx
        assert.deepEqual(stored.signature, [canonical.toUpperCase()])
      },
    )
  }

  it.each([false, true])(
    'rejects malformed signatures before mutation (unlocked=%s)',
    async (unlocked) => {
      const { node, provider, owner, signed } = await fixture()
      if (unlocked) await node.tre.unlockedAccounts(owner)
      const signature = signed.signature![0]
      const height = nodeCore(node).blocks.height()
      for (const malformed of [signature + 'a', 'gg'.repeat(65), '0x0x' + signature, 123]) {
        const invalid = { ...signed, signature: [malformed] } as SignedTronTx
        const reply = await provider.request({
          method: 'wallet/broadcasttransaction',
          params: invalid,
        })
        assert.isFalse(reply.result)
        if (!('code' in reply)) throw new Error('Expected a broadcast rejection')
        assert.strictEqual(reply.code, 'SIGERROR')
        assert.strictEqual(nodeCore(node).blocks.height(), height)
        assert.isUndefined(nodeCore(node).txs.get(signed.txID))
      }
      const retry = await provider.request({
        method: 'wallet/broadcasttransaction',
        params: signed,
      })
      assert.isTrue(retry.result, JSON.stringify(retry))
    },
  )

  it.each([CONTRACT_TYPE.TransferContract, CONTRACT_TYPE.CancelAllUnfreezeV2Contract])(
    'rejects an UnfreezeAsset Any with mismatched contract enum %s',
    async (type) => {
      const { node, provider, key, owner } = await fixture()
      const start = nodeCore(node).head().timestampMs + 60_000
      const issue = await provider.request({
        method: 'wallet/createassetissue',
        params: {
          owner_address: owner,
          name: 'MismatchAsset',
          abbr: 'MA',
          total_supply: 100,
          frozen_supply: [{ frozen_amount: 5, frozen_days: 1 }],
          trx_num: 1,
          num: 1,
          start_time: start,
          end_time: start + 2 * 86_400_000,
          url: 'https://asset.invalid',
          visible: true,
        },
      })
      if ('Error' in issue) throw new Error(issue.Error)
      const issued = await provider.request({
        method: 'wallet/broadcasttransaction',
        params: utils.crypto.signTransaction(key, issue),
      })
      assert.isTrue(issued.result, JSON.stringify(issued))
      await node.tre.increaseTime(86_461)
      const draft = await provider.request({
        method: 'wallet/unfreezeasset',
        params: { owner_address: owner, visible: true },
      })
      if ('Error' in draft) throw new Error(draft.Error)
      const packet = transactionToPb(draft as unknown as SignedTronTx) as unknown as {
        getRawData(): {
          getContractList(): { setType(value: number): void }[]
          serializeBinary(): Uint8Array
        }
        addSignature(value: Uint8Array): void
        serializeBinary(): Uint8Array
      }
      const raw = packet.getRawData()
      raw.getContractList()[0].setType(type)
      const txID = utils.ethersUtils.sha256(raw.serializeBinary()).slice(2)
      packet.addSignature(
        hexToBytes(`0x${utils.crypto.signTransaction(key, { txID }).signature![0]}`),
      )
      const height = nodeCore(node).blocks.height()
      await expect(
        provider.request({
          method: 'wallet/broadcasthex',
          params: { transaction: bytesToHex(packet.serializeBinary()) },
        }),
      ).rejects.toBeInstanceOf(ProtobufParseError)
      assert.strictEqual(nodeCore(node).blocks.height(), height)
      assert.isUndefined(nodeCore(node).txs.get(txID))
    },
  )

  it('handles null and non-array JSON signature fields without throwing TypeError', async () => {
    const { node, provider, owner, signed } = await fixture()
    const withNull = { ...signed, signature: null } as unknown as SignedTronTx
    const rejectedNull = await provider.request({
      method: 'wallet/broadcasttransaction',
      params: withNull,
    })
    assert.isFalse(rejectedNull.result)
    if (!('code' in rejectedNull)) throw new Error('Expected broadcast rejection')
    assert.strictEqual(rejectedNull.code, 'SIGERROR')

    const withString = { ...signed, signature: signed.signature![0] } as unknown as SignedTronTx
    const rejectedString = await provider.request({
      method: 'wallet/broadcasttransaction',
      params: withString,
    })
    assert.isFalse(rejectedString.result)
    if (!('code' in rejectedString)) throw new Error('Expected broadcast rejection')
    assert.strictEqual(rejectedString.code, 'SIGERROR')

    await node.tre.unlockedAccounts(owner)
    const acceptedNull = await provider.request({
      method: 'wallet/broadcasttransaction',
      params: { ...signed, signature: null } as unknown as SignedTronTx,
    })
    assert.isTrue(acceptedNull.result, JSON.stringify(acceptedNull))
  })

  it('merges repeated CreateSmartContract.new_contract fragments so code_hash cannot be bypassed', async () => {
    const { node, provider, key, owner } = await fixture()
    const draft = await provider.request({
      method: 'wallet/deploycontract',
      params: {
        owner_address: owner,
        bytecode: '600160005260206000f3',
        abi: '[]',
        fee_limit: 100_000_000,
        name: 'SplitDeploy',
        consume_user_resource_percent: 100,
        origin_energy_limit: 1,
      },
    })
    if ('Error' in draft) throw new Error(draft.Error)
    const packet = transactionToPb(draft as unknown as SignedTronTx) as unknown as {
      getRawData(): {
        getContractList(): {
          getParameter(): { getValue_asU8(): Uint8Array; setValue(value: Uint8Array): void }
        }[]
        serializeBinary(): Uint8Array
      }
      addSignature(value: Uint8Array): void
      serializeBinary(): Uint8Array
    }
    const raw = packet.getRawData()
    const param = raw.getContractList()[0].getParameter()
    const proto = (
      globalThis as unknown as {
        TronWebProto: {
          CreateSmartContract: {
            deserializeBinary(bytes: Uint8Array): {
              getNewContract(): { serializeBinary(): Uint8Array }
            }
          }
        }
      }
    ).TronWebProto
    const smart = proto.CreateSmartContract.deserializeBinary(param.getValue_asU8())
      .getNewContract()
      .serializeBinary()
    const ownerHex = String(draft.raw_data.contract[0].parameter.value.owner_address)
    // Emit two separate new_contract (field 2) submessages: first carries code_hash (field 9),
    // second carries the regular SmartContract body without repeating code_hash.
    const splitPayload = concatBytes(
      field(1, hexToBytes(`0x${ownerHex}`)),
      field(2, field(9, new Uint8Array(32).fill(0xab))),
      field(2, smart),
    )
    param.setValue(splitPayload)
    const rawBytes = raw.serializeBinary()
    const txID = utils.ethersUtils.sha256(rawBytes).slice(2)
    packet.addSignature(
      hexToBytes(`0x${utils.crypto.signTransaction(key, { txID }).signature![0]}`),
    )
    const reply = await provider.request({
      method: 'wallet/broadcasthex',
      params: { transaction: bytesToHex(packet.serializeBinary()) },
    })
    assert.isTrue(reply.result, JSON.stringify(reply))
    const info = await provider.request({
      method: 'wallet/gettransactioninfobyid',
      params: { value: txID },
    })
    assert.strictEqual(info.receipt?.result, 'OUT_OF_TIME')
    assert.strictEqual(nodeCore(node).blocks.head().number, BigInt(info.blockNumber ?? 0))
  })

  it('merges repeated AccountPermissionUpdateContract.owner fragments on broadcasthex', async () => {
    const { provider, key, owner } = await fixture()
    const ownerHex = TronWeb.address.toHex(owner)
    const ownerBytes = hexToBytes(`0x${ownerHex}`)
    const draft = await provider.request({
      method: 'wallet/accountpermissionupdate',
      params: {
        owner_address: ownerHex,
        owner: {
          type: 0,
          permission_name: 'owner',
          threshold: 2,
          keys: [{ address: ownerHex, weight: 2 }],
        },
        actives: [
          {
            type: 2,
            id: 2,
            permission_name: 'active0',
            threshold: 1,
            operations: '7fff1fc0033ec30f000000000000000000000000000000000000000000000000',
            keys: [{ address: ownerHex, weight: 1 }],
          },
        ],
      },
    })
    if ('Error' in draft) throw new Error(draft.Error)
    const packet = transactionToPb(draft as unknown as SignedTronTx) as unknown as {
      getRawData(): {
        getContractList(): {
          getParameter(): { getValue_asU8(): Uint8Array; setValue(value: Uint8Array): void }
        }[]
        serializeBinary(): Uint8Array
      }
      addSignature(value: Uint8Array): void
      serializeBinary(): Uint8Array
    }
    const raw = packet.getRawData()
    const param = raw.getContractList()[0].getParameter()
    // Build AccountPermissionUpdateContract with owner (field 2) split across two fragments:
    // The second fragment supplies keys and explicitly resets type and parent_id
    // to their defaults. Other fields from the first fragment still apply.
    const keyMsg = concatBytes(field(1, ownerBytes), concatBytes(Uint8Array.of(0x10), varint(2n)))
    const ownerFrag1 = concatBytes(
      Uint8Array.of(0x08, 1),
      field(3, new TextEncoder().encode('owner')),
      concatBytes(Uint8Array.of(0x20), varint(2n)),
      Uint8Array.of(0x28, 1),
    )
    const ownerFrag2 = concatBytes(Uint8Array.of(0x08, 0, 0x28, 0), field(7, keyMsg))
    const activeMsg = concatBytes(
      concatBytes(Uint8Array.of(0x08), varint(2n)),
      concatBytes(Uint8Array.of(0x10), varint(2n)),
      field(3, new TextEncoder().encode('active0')),
      concatBytes(Uint8Array.of(0x20), varint(1n)),
      field(6, hexToBytes('0x7fff1fc0033ec30f000000000000000000000000000000000000000000000000')),
      field(7, concatBytes(field(1, ownerBytes), concatBytes(Uint8Array.of(0x10), varint(1n)))),
    )
    param.setValue(
      concatBytes(
        field(1, ownerBytes),
        field(2, ownerFrag1),
        field(2, ownerFrag2),
        field(4, activeMsg),
      ),
    )
    const rawBytes = raw.serializeBinary()
    const txID = utils.ethersUtils.sha256(rawBytes).slice(2)
    packet.addSignature(
      hexToBytes(`0x${utils.crypto.signTransaction(key, { txID }).signature![0]}`),
    )
    const reply = await provider.request({
      method: 'wallet/broadcasthex',
      params: { transaction: bytesToHex(packet.serializeBinary()) },
    })
    assert.isTrue(reply.result, JSON.stringify(reply))
    const account = await provider.request({
      method: 'wallet/getaccount',
      params: { address: ownerHex },
    })
    assert.strictEqual(BigInt(account.owner_permission?.threshold ?? 0), 2n)
    assert.strictEqual(account.owner_permission?.permission_name, 'owner')
  })

  it('rejects broadcasthex cleanly when a secondary contract omits parameter', async () => {
    const { provider } = await fixture()
    const createTypeUrl = new TextEncoder().encode(
      'type.googleapis.com/protocol.CreateSmartContract',
    )
    // Contract 0: CreateSmartContract missing new_contract (returns early validationError).
    const c0 = concatBytes(
      concatBytes(Uint8Array.of(0x08), varint(BigInt(CONTRACT_TYPE.CreateSmartContract))),
      field(2, field(1, createTypeUrl)),
    )
    // Contract 1: omits field 2 (parameter).
    const c1 = concatBytes(Uint8Array.of(0x08), varint(BigInt(CONTRACT_TYPE.TransferContract)))
    const rawBytes = concatBytes(field(11, c0), field(11, c1))
    const packetBytes = field(1, rawBytes)
    const reply = await provider.request({
      method: 'wallet/broadcasthex',
      params: { transaction: bytesToHex(packetBytes) },
    })
    assert.isFalse(reply.result)
    assert.strictEqual(reply.code, 'CONTRACT_VALIDATE_ERROR')
  })

  it('decodes AssetIssueContract int32 fields with 32-bit truncation and ignores mismatched wire types', async () => {
    const { node, provider, key, owner } = await fixture()
    const ownerHex = TronWeb.address.toHex(owner)
    const start = nodeCore(node).head().timestampMs + 60_000
    const draft = await provider.request({
      method: 'wallet/createassetissue',
      params: {
        owner_address: owner,
        name: 'Int32Asset',
        abbr: 'I32',
        total_supply: 100,
        trx_num: 1,
        num: 1,
        start_time: start,
        end_time: start + 2 * 86_400_000,
        url: 'https://asset.invalid',
        visible: true,
      },
    })
    if ('Error' in draft) throw new Error(draft.Error)
    const packet = transactionToPb(draft as unknown as SignedTronTx) as unknown as {
      getRawData(): {
        getContractList(): {
          getParameter(): { getValue_asU8(): Uint8Array; setValue(value: Uint8Array): void }
        }[]
        serializeBinary(): Uint8Array
      }
      addSignature(value: Uint8Array): void
      serializeBinary(): Uint8Array
    }
    const raw = packet.getRawData()
    const param = raw.getContractList()[0].getParameter()
    const originalValue = param.getValue_asU8()

    // 1) trx_num (field 6, int32) encoded as 0xffffffff (-1 in int32) must be rejected, not treated as +4294967295.
    param.setValue(concatBytes(originalValue, Uint8Array.of(0x30), varint(0xffffffffn)))
    let rawBytes = raw.serializeBinary()
    let txID = utils.ethersUtils.sha256(rawBytes).slice(2)
    packet.addSignature(
      hexToBytes(`0x${utils.crypto.signTransaction(key, { txID }).signature![0]}`),
    )
    const rejected = await provider.request({
      method: 'wallet/broadcasthex',
      params: { transaction: bytesToHex(packet.serializeBinary()) },
    })
    assert.isFalse(rejected.result)
    assert.strictEqual(rejected.code, 'CONTRACT_VALIDATE_ERROR')

    // 2) Unknown mismatched wire-type trailing field on owner_address (field 1, wire 0 instead of wire 2)
    // and frozen_supply (field 5, wire 0 instead of wire 2) must not drop legitimate fields or fail decoding.
    const packet2 = transactionToPb(draft as unknown as SignedTronTx) as unknown as typeof packet
    const raw2 = packet2.getRawData()
    const param2 = raw2.getContractList()[0].getParameter()
    param2.setValue(
      concatBytes(originalValue, Uint8Array.of(0x08, 0x01), Uint8Array.of(0x28, 0x01)),
    )
    rawBytes = raw2.serializeBinary()
    txID = utils.ethersUtils.sha256(rawBytes).slice(2)
    packet2.addSignature(
      hexToBytes(`0x${utils.crypto.signTransaction(key, { txID }).signature![0]}`),
    )
    const accepted = await provider.request({
      method: 'wallet/broadcasthex',
      params: { transaction: bytesToHex(packet2.serializeBinary()) },
    })
    assert.isTrue(accepted.result, JSON.stringify(accepted))
    assert.strictEqual(ownerHex.length, 42)
  })

  it('rejects lone UTF-16 surrogates in JSON CreateSmartContract names while accepting valid surrogate pairs', async () => {
    const { provider, key, owner } = await fixture()
    const makeSignedDeploy = async (name: string) => {
      const draft = await provider.request({
        method: 'wallet/deploycontract',
        params: {
          owner_address: owner,
          bytecode: '60006000f3',
          fee_limit: 1_000_000,
          consume_user_resource_percent: 100,
          origin_energy_limit: 1,
          name: 'ValidName',
          visible: true,
        },
      })
      if ('Error' in draft) throw new Error(draft.Error)
      const contract = (draft as unknown as SignedTronTx).raw_data.contract[0]
      ;(contract.parameter.value.new_contract as Record<string, unknown>).name = name
      const rawBytes = transactionToPb(draft as unknown as SignedTronTx)
        .getRawData()
        .serializeBinary()
      const txID = utils.ethersUtils.sha256(rawBytes).slice(2)
      const signed = utils.crypto.signTransaction(key, {
        ...(draft as unknown as SignedTronTx),
        txID,
        raw_data_hex: bytesToHex(rawBytes).slice(2),
      }) as unknown as SignedTronTx
      return signed
    }

    for (const badName of ['\ud800', 'a\ud800b', 'a\udc00b', '\ud800\ud800']) {
      const signed = await makeSignedDeploy(badName)
      const reply = await provider.request({
        method: 'wallet/broadcasttransaction',
        params: signed,
      })
      assert.isFalse(reply.result)
      if (!('code' in reply)) throw new Error('Expected broadcast rejection')
      assert.strictEqual(reply.code, 'CONTRACT_VALIDATE_ERROR')
    }

    const validEmoji = await makeSignedDeploy('Rocket🚀')
    const ok = await provider.request({
      method: 'wallet/broadcasttransaction',
      params: validEmoji,
    })
    assert.isTrue(ok.result, JSON.stringify(ok))
  })

  it('truncates wire enum fields to int32 and rejects unknown ResourceCode values on broadcasthex', async () => {
    const { provider, key, owner } = await fixture()
    const ownerHex = TronWeb.address.toHex(owner)
    const ownerBytes = hexToBytes(`0x${ownerHex}`)
    const draft = await provider.request({
      method: 'wallet/freezebalancev2',
      params: {
        owner_address: owner,
        frozen_balance: 1_000_000,
        resource: 'BANDWIDTH',
        visible: true,
      },
    })
    if ('Error' in draft) throw new Error(draft.Error)

    const broadcastFreezeWithRawResource = async (rawResource: bigint) => {
      const packet = transactionToPb(draft as unknown as SignedTronTx) as unknown as {
        getRawData(): {
          getContractList(): {
            getParameter(): { getValue_asU8(): Uint8Array; setValue(value: Uint8Array): void }
          }[]
          serializeBinary(): Uint8Array
        }
        addSignature(value: Uint8Array): void
        serializeBinary(): Uint8Array
      }
      const raw = packet.getRawData()
      const param = raw.getContractList()[0].getParameter()
      // FreezeBalanceV2Contract: field 1 owner_address, field 2 frozen_balance, field 3 resource
      param.setValue(
        concatBytes(
          field(1, ownerBytes),
          Uint8Array.of(0x10),
          varint(1_000_000n),
          Uint8Array.of(0x18),
          varint(rawResource),
        ),
      )
      const rawBytes = raw.serializeBinary()
      const txID = utils.ethersUtils.sha256(rawBytes).slice(2)
      packet.addSignature(
        hexToBytes(`0x${utils.crypto.signTransaction(key, { txID }).signature![0]}`),
      )
      return provider.request({
        method: 'wallet/broadcasthex',
        params: { transaction: bytesToHex(packet.serializeBinary()) },
      })
    }

    // Unknown ResourceCode values (3 and int32 -1) must be rejected, not coerced to BANDWIDTH.
    for (const invalidCode of [3n, 0xffffffffn]) {
      const rejected = await broadcastFreezeWithRawResource(invalidCode)
      assert.isFalse(rejected.result, JSON.stringify(rejected))
      assert.strictEqual(rejected.code, 'CONTRACT_VALIDATE_ERROR')
      assert.include(String(rejected.message), 'ResourceCode error')
    }

    // Wide varint 0x100000001 truncates to int32 1 (ENERGY), not BANDWIDTH.
    const energyReply = await broadcastFreezeWithRawResource(0x1_0000_0001n)
    assert.isTrue(energyReply.result, JSON.stringify(energyReply))
    const account = await provider.request({
      method: 'wallet/getaccount',
      params: { address: ownerHex },
    })
    assert.isTrue(
      (account.frozenV2 ?? []).some(
        (entry) => entry.type === 'ENERGY' && BigInt(entry.amount ?? 0) === 1_000_000n,
      ),
    )

    // AccountCreateContract.type (field 3) also truncates wide varint values to int32: 0x100000002 -> Contract (2).
    const fresh = utils.accounts.generateAccount()
    const freshHex = fresh.address.hex
    const createDraft = await provider.request({
      method: 'wallet/createaccount',
      params: {
        owner_address: owner,
        account_address: fresh.address.base58,
        visible: true,
      },
    })
    if ('Error' in createDraft) throw new Error(createDraft.Error)
    const createPacket = transactionToPb(createDraft as unknown as SignedTronTx) as unknown as {
      getRawData(): {
        getContractList(): {
          getParameter(): { getValue_asU8(): Uint8Array; setValue(value: Uint8Array): void }
        }[]
        serializeBinary(): Uint8Array
      }
      addSignature(value: Uint8Array): void
      serializeBinary(): Uint8Array
    }
    const createRaw = createPacket.getRawData()
    const createParam = createRaw.getContractList()[0].getParameter()
    createParam.setValue(
      concatBytes(createParam.getValue_asU8(), Uint8Array.of(0x18), varint(0x1_0000_0002n)),
    )
    const createTxId = utils.ethersUtils.sha256(createRaw.serializeBinary()).slice(2)
    createPacket.addSignature(
      hexToBytes(`0x${utils.crypto.signTransaction(key, { txID: createTxId }).signature![0]}`),
    )
    const createReply = await provider.request({
      method: 'wallet/broadcasthex',
      params: { transaction: bytesToHex(createPacket.serializeBinary()) },
    })
    assert.isTrue(createReply.result, JSON.stringify(createReply))
    const createdAccount = await provider.request({
      method: 'wallet/getaccount',
      params: { address: freshHex },
    })
    assert.strictEqual(createdAccount.type, 'Contract')
  })
})
