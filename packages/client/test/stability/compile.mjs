import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const solc = require('solc')
const source = readFileSync(new URL('./Workload.sol', import.meta.url), 'utf8')
const settings = {
  evmVersion: 'paris',
  optimizer: { enabled: true, runs: 200 },
  outputSelection: { '*': { '*': ['abi', 'evm.deployedBytecode.object'] } },
}
const output = JSON.parse(
  solc.compile(
    JSON.stringify({
      language: 'Solidity',
      sources: { 'Workload.sol': { content: source } },
      settings,
    }),
  ),
)
const errors = (output.errors ?? []).filter((error) => error.severity === 'error')
if (errors.length) throw new Error(JSON.stringify(errors))
writeFileSync(
  new URL('./contracts.json', import.meta.url),
  JSON.stringify(
    {
      compiler: solc.version(),
      compilerSha256: createHash('sha256')
        .update(readFileSync(require.resolve('solc/soljson.js')))
        .digest('hex'),
      sourceSha256: createHash('sha256').update(source).digest('hex'),
      settings,
      contracts: Object.fromEntries(
        Object.entries(output.contracts['Workload.sol']).map(([name, value]) => [
          name,
          { abi: value.abi, runtime: value.evm.deployedBytecode.object },
        ]),
      ),
    },
    null,
    2,
  ) + '\n',
)
