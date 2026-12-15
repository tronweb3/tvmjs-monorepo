import { createAddressFromString, hexToBytes } from '@tvmjs/util'

// java-tron HistoryBlockHashUtil at 5c449a18a2bb995d3b688d1587e664d909b473c7.
export const HISTORY_STORAGE_ADDRESS = createAddressFromString(
  '0x0000f90827f1c53a10cb7a02335b175320002935',
)
export const HISTORY_DEPLOYER_ADDRESS = '413462413af4609098e1e27a490f554f260213d685'
export const HISTORY_STORAGE_NAME = 'BlockHashHistory'
export const HISTORY_SERVE_WINDOW = 8191n
export const HISTORY_STORAGE_CODE = hexToBytes(
  '0x3373fffffffffffffffffffffffffffffffffffffffe14604657602036036042575f35600143038111604257611fff81430311604257611fff9006545f5260205ff35b5f5ffd5b5f35611fff60014303065500',
)
