import { createZeroAddress } from '@tvmjs/util'
import { assert, describe, it } from 'vitest'

import {
  cliqueEpochTransitionSigners,
  cliqueExtraSeal,
  cliqueExtraVanity,
  cliqueIsEpochTransition,
  cliqueSigner,
  cliqueVerifySignature,
  createBlockHeader,
  createSealedCliqueBlock,
  createSealedCliqueBlockHeader,
} from '../src/index.ts'

import { SIGNER_A } from '@tvmjs/testdata'
import { cliqueCommon } from './helpers.ts'

describe('[Header]: Clique PoA Functionality', () => {
  const common = cliqueCommon()

  it('validates both sealed formats by default and supports an explicit opt-out', () => {
    const data = { number: 1, mixHash: new Uint8Array(32).fill(1) }
    for (const skipConsensusFormatValidation of [undefined, false, true]) {
      const opts = { common, skipConsensusFormatValidation }
      const sealHeader = () => createSealedCliqueBlockHeader(data, SIGNER_A.privateKey, opts)
      const sealBlock = () => createSealedCliqueBlock({ header: data }, SIGNER_A.privateKey, opts)
      for (const seal of [sealHeader, sealBlock]) {
        if (skipConsensusFormatValidation) assert.doesNotThrow(seal)
        else assert.throws(seal, /mixHash must be filled with zeros/)
      }
    }
  })

  describe.each([
    { mode: 'default', options: {}, frozen: true },
    { mode: 'enabled', options: { freeze: true }, frozen: true },
    { mode: 'disabled', options: { freeze: false }, frozen: false },
  ])('sealing with freezing $mode', ({ options, frozen }) => {
    it('seals the header and applies its freeze option', () => {
      const header = createSealedCliqueBlockHeader({ number: 1 }, SIGNER_A.privateKey, {
        common,
        ...options,
      })
      assert.isTrue(cliqueSigner(header).equals(SIGNER_A.address))
      assert.strictEqual(Object.isFrozen(header), frozen)
    })

    it('seals the block and applies its freeze option to both block and header', () => {
      const block = createSealedCliqueBlock(
        { header: { number: 1 }, transactions: [{}] },
        SIGNER_A.privateKey,
        {
          common,
          ...options,
        },
      )
      assert.isTrue(cliqueSigner(block.header).equals(SIGNER_A.address))
      assert.strictEqual(Object.isFrozen(block.header), frozen)
      assert.strictEqual(Object.isFrozen(block), frozen)
      assert.strictEqual(Object.isFrozen(block.transactions[0]), frozen)
      assert.strictEqual(Object.isFrozen(block.transactions[0].sign(SIGNER_A.privateKey)), frozen)
    })
  })

  it('Header Data', () => {
    let header = createBlockHeader({ number: 1 })
    assert.throws(
      () => {
        cliqueIsEpochTransition(header)
      },
      undefined,
      undefined,
      'cliqueIsEpochTransition() -> should throw without Clique metadata',
    )

    header = createBlockHeader({ extraData: new Uint8Array(97) }, { common })
    assert.isTrue(
      cliqueIsEpochTransition(header),
      'cliqueIsEpochTransition() -> should indicate an epoch transition for the genesis block',
    )

    header = createBlockHeader({ number: 1, extraData: new Uint8Array(97) }, { common })
    assert.isFalse(
      cliqueIsEpochTransition(header),
      'cliqueIsEpochTransition() -> should correctly identify a non-epoch block',
    )
    assert.deepEqual(
      cliqueExtraVanity(header),
      new Uint8Array(32),
      'cliqueExtraVanity() -> should return correct extra vanity value',
    )
    assert.deepEqual(
      cliqueExtraSeal(header),
      new Uint8Array(65),
      'cliqueExtraSeal() -> should return correct extra seal value',
    )
    assert.throws(
      () => {
        cliqueEpochTransitionSigners(header)
      },
      undefined,
      undefined,
      'cliqueEpochTransitionSigners() -> should throw on non-epoch block',
    )

    header = createBlockHeader({ number: 60000, extraData: new Uint8Array(137) }, { common })
    assert.isTrue(
      cliqueIsEpochTransition(header),
      'cliqueIsEpochTransition() -> should correctly identify an epoch block',
    )
    assert.deepEqual(
      cliqueExtraVanity(header),
      new Uint8Array(32),
      'cliqueExtraVanity() -> should return correct extra vanity value',
    )
    assert.deepEqual(
      cliqueExtraSeal(header),
      new Uint8Array(65),
      'cliqueExtraSeal() -> should return correct extra seal value',
    )
    const msg =
      'cliqueEpochTransitionSigners() -> should return the correct epoch transition signer list on epoch block'
    assert.deepEqual(
      cliqueEpochTransitionSigners(header),
      [createZeroAddress(), createZeroAddress()],
      msg,
    )
  })

  it('Signing', () => {
    const cliqueSignerKey = SIGNER_A.privateKey

    let header = createSealedCliqueBlockHeader(
      { number: 1, extraData: new Uint8Array(97) },
      cliqueSignerKey,
      { common, freeze: false },
    )

    assert.strictEqual(header.extraData.length, 97)
    assert.isTrue(cliqueVerifySignature(header, [SIGNER_A.address]), 'should verify signature')
    assert.isTrue(
      cliqueSigner(header).equals(SIGNER_A.address),
      'should recover the correct signer address',
    )

    header = createBlockHeader({ extraData: new Uint8Array(97) }, { common })
    assert.isTrue(
      cliqueSigner(header).equals(createZeroAddress()),
      'should return zero address on default block',
    )
  })
})
