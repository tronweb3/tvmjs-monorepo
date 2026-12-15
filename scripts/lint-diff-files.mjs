import { readFile } from 'node:fs/promises'
import { ESLint } from 'eslint'

const inputPath = process.argv[2]
if (!inputPath || process.argv.length !== 3) {
  console.error('Expected one NUL-delimited file list.')
  process.exit(2)
}

const input = await readFile(inputPath)
if (input.length === 0 || input[input.length - 1] !== 0) {
  console.error('Invalid NUL-delimited file list.')
  process.exit(2)
}

const rawFiles = input.subarray(0, -1).toString('utf8').split('\0')
if (rawFiles.some((file) => file.length === 0)) {
  console.error('Invalid NUL-delimited file list.')
  process.exit(2)
}
const files = [...new Set(rawFiles)]

for (const file of files) {
  process.stdout.write(`${JSON.stringify(file)}\n`)
}

const eslint = new ESLint({
  overrideConfigFile: './eslint.config.mjs',
  globInputPaths: false,
  warnIgnored: false,
})
const results = await eslint.lintFiles(files)
const formatter = await eslint.loadFormatter('stylish')
const output = await formatter.format(results)
if (output) {
  process.stdout.write(output)
}

process.exitCode = ESLint.getErrorResults(results).length > 0 ? 1 : 0
