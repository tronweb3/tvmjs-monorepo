import type { TronProposalsDict } from './types.ts'

/**
 * TRON governance proposals known to TVMJS.
 *
 * Entries register proposal IDs and names so activation state can be stored
 * and queried via `Common` (see `CommonOpts.activatedProposals` /
 * `Common.isActivatedProposal`). Common does not attach EIPs or params to a
 * proposal; execution consumers are responsible for applying the relevant
 * feature gates. Whether and in which combination these proposals activate on
 * a given network is subject to TRON governance.
 */
export const tronProposalsDict: TronProposalsDict = Object.freeze({
  /**
   * Proposal 65: ALLOW_HIGHER_LIMIT_FOR_MAX_CPU_TIME_OF_ONE_TX
   * Scope: adds 1 Energy to MLOAD, MSTORE and MSTORE8.
   */
  65: Object.freeze({ name: 'ALLOW_HIGHER_LIMIT_FOR_MAX_CPU_TIME_OF_ONE_TX' }),
  /**
   * Proposal 89: ALLOW_TVM_BLOB
   * Scope: zero-valued BLOBHASH and BLOBBASEFEE compatibility instructions.
   * Does not enable Ethereum Blob transactions or execution context.
   */
  89: Object.freeze({ name: 'ALLOW_TVM_BLOB' }),
  /**
   * Proposal 95: ALLOW_TVM_PRAGUE
   * Scope: TIP-2935 BlockHashHistory installation and block writes in client.
   * Does not activate EIP-2935/7709 or change the BLOCKHASH instruction.
   */
  95: Object.freeze({ name: 'ALLOW_TVM_PRAGUE' }),
  /**
   * Proposal 96: ALLOW_TVM_OSAKA
   * Scope: EIP-7939, EIP-7823, EIP-7883, EIP-7951, TIP-854, TIP-871
   * TVM gates CLZ, MODEXP, P256VERIFY and signature input validation directly
   * on this proposal. VOTEWITNESS and resource opcodes remain unsupported.
   */
  96: Object.freeze({ name: 'ALLOW_TVM_OSAKA' }),
  /**
   * Proposal 97: exact resource conversion, quotas and recovery-window math.
   * The client applies it to supported wallet resource operations; it does
   * not enable TVM's unsupported resource/voting opcodes.
   */
  97: Object.freeze({ name: 'ALLOW_HARDEN_RESOURCE_CALCULATION' }),
  /**
   * Proposal 99: explicit full-slot storage compatibility for new state.
   * TVMJS uses its own storage format. Omitting this proposal does not select
   * Java's unsupported legacy row aliases, migration or tombstone format.
   */
  99: Object.freeze({ name: 'ALLOW_OPTIMIZE_TVM_STORAGE' }),
})
