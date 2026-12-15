import { assert, describe, it } from 'vitest'

import { Common, DEFAULT_FORK_VERSION, TronMainnet } from '../src/index.ts'

describe('[Common]: java-tron fork version', () => {
  it('defaults to the 4.8.2.3 baseline', () => {
    const common = new Common({ chain: TronMainnet })
    assert.strictEqual(DEFAULT_FORK_VERSION, '4.8.2.3')
    assert.strictEqual(common.forkVersion(), '4.8.2.3')
    for (const passed of ['4.7.1', '4.8.1.1', '4.8.2', '4.8.2.2', '4.8.2.3']) {
      assert.isTrue(common.isForkVersionPassed(passed), passed)
    }
    assert.isFalse(common.isForkVersionPassed('4.8.2.4'))
  })

  it('compares versions numerically, segment by segment', () => {
    const common = new Common({ chain: TronMainnet, forkVersion: '4.8.2' })
    assert.isTrue(common.isForkVersionPassed('4.8.1.1'))
    assert.isTrue(common.isForkVersionPassed('4.8.2'))
    assert.isTrue(common.isForkVersionPassed('4.8.2.0'))
    assert.isFalse(common.isForkVersionPassed('4.8.2.2'))
    assert.isFalse(common.isForkVersionPassed('4.10'))
    assert.isTrue(
      new Common({ chain: TronMainnet, forkVersion: '4.10' }).isForkVersionPassed('4.9.9'),
    )
  })

  it('rejects malformed versions', () => {
    for (const forkVersion of ['', '4.8.', 'v4.8.2', '4.8.x', '4..8', ' 4.8.2']) {
      assert.throws(() => new Common({ chain: TronMainnet, forkVersion }), /Invalid fork version/)
    }
    const common = new Common({ chain: TronMainnet })
    assert.throws(() => common.isForkVersionPassed('latest'), /Invalid fork version/)
  })

  it('is preserved by copy and part of compatibility', () => {
    const older = new Common({ chain: TronMainnet, forkVersion: '4.7.1' })
    assert.strictEqual(older.copy().forkVersion(), '4.7.1')
    assert.isTrue(older.isCompatibleWith(older.copy()))
    assert.isFalse(older.isCompatibleWith(new Common({ chain: TronMainnet })))
    assert.isTrue(
      new Common({ chain: TronMainnet, forkVersion: '4.8.2.3' }).isCompatibleWith(
        new Common({ chain: TronMainnet }),
      ),
    )
  })
})
