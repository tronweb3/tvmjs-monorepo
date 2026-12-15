/**
 * Read-only release preparation check since the merge base with master (or a supplied Git ref).
 * Includes committed, staged, unstaged and untracked source changes. Checks
 * workspace pins, lockfile metadata and README version headings; registry
 * availability remains a release check. Usage: npm run release:check -- [baseline]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

interface Manifest {
  [key: string]: unknown
  name: string
  version: string
  private?: boolean
  bin?: string | Record<string, string>
  main?: string
  module?: string
  types?: string
  exports?: unknown
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

function semver(version: string): { core: bigint[]; prerelease: string[] } | undefined {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version)
  if (match === null) return undefined
  const prerelease = match[4]?.split('.') ?? []
  if (prerelease.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0'))) return undefined
  return { core: match.slice(1, 4).map(BigInt), prerelease }
}

function compareVersions(a: NonNullable<ReturnType<typeof semver>>, b: NonNullable<ReturnType<typeof semver>>): number {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0)
    return Number(a.prerelease.length === 0) - Number(b.prerelease.length === 0)
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const left = a.prerelease[i], right = b.prerelease[i]
    if (left === undefined || right === undefined) return left === undefined ? -1 : 1
    if (left === right) continue
    const leftNumeric = /^\d+$/.test(left), rightNumeric = /^\d+$/.test(right)
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    return leftNumeric ? (BigInt(left) > BigInt(right) ? 1 : -1) : (left > right ? 1 : -1)
  }
  return 0
}

const root = fileURLToPath(new URL('..', import.meta.url))
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
const baseline = process.argv[2] ?? 'master'
let baselineCommit: string
try {
  baselineCommit = git('rev-parse', '--verify', '--quiet', '--end-of-options', `${baseline}^{commit}`)
} catch {
  console.error(`Baseline "${baseline}" is not a valid Git commit reference.`)
  process.exit(1)
}
const changeBase = git('merge-base', baselineCommit, 'HEAD')
const readJSON = (path: string) => JSON.parse(readFileSync(resolve(root, path), 'utf8'))
const lock = readJSON('package-lock.json') as { packages: Record<string, Manifest> }
const packages = readdirSync(resolve(root, 'packages'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .filter((entry) => existsSync(resolve(root, 'packages', entry.name, 'package.json')))
  .map((entry) => ({
    dir: entry.name,
    manifest: readJSON(`packages/${entry.name}/package.json`) as Manifest,
  }))
const versions = new Map(packages.map(({ manifest }) => [manifest.name, manifest.version]))
const changedFiles = [
  ...git('diff', '--no-renames', '--name-only', '-z', changeBase).split('\0'),
  ...git('ls-files', '-z', '--others', '--exclude-standard').split('\0'),
]
const sharedBuildChanged = changedFiles.some((path) =>
  /^(?:tsconfig(?:\.prod[^/]*)?\.json|config\/(?:tsconfig[^/]*\.json|cli\/(?:ts-build|prepublish)\.sh))$/.test(path),
)
const sourceChanges = new Set(
  changedFiles.map((path) => /^packages\/([^/]+)\/(?:(?:src|bin)\/|tsconfig(?:\.prod[^/]*)?\.json$|\.npmignore$)/.exec(path)?.[1]).filter(Boolean),
)
const runtimeSections = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const
const sections = [...runtimeSections, 'devDependencies'] as const
const errors: string[] = []
const releases: string[] = []
const releaseManifest = (manifest: Manifest): Record<string, unknown> => {
  const { version: _version, devDependencies: _devDependencies, scripts, ...fields } = manifest
  for (const section of runtimeSections) fields[section] = manifest[section] ?? {}
  const commands = scripts as Record<string, string> | undefined
  return { ...fields, scripts: Object.fromEntries(
    ['build', 'prepublishOnly', 'prepack', 'prepare'].filter((key) => commands?.[key] !== undefined).map((key) => [key, commands![key]]),
  ) }
}

for (const { dir, manifest } of packages) {
  const locked = lock.packages[`packages/${dir}`]
  if (locked?.version !== manifest.version)
    errors.push(`${manifest.name}: lockfile version mismatch`)
  for (const section of sections) {
    if (!isDeepStrictEqual(locked?.[section] ?? {}, manifest[section] ?? {})) {
      errors.push(`${manifest.name}: lockfile ${section} mismatch`)
    }
    for (const [name, version] of Object.entries(manifest[section] ?? {})) {
      const local = versions.get(name)
      if (local !== undefined && version !== local) {
        errors.push(`${manifest.name}: ${section}.${name} is ${version}, workspace is ${local}`)
      }
    }
  }

  if (manifest.private) continue
  const currentVersion = semver(manifest.version)
  if (currentVersion === undefined) errors.push(`${manifest.name}: invalid semver ${manifest.version}`)
  if (dir === 'client') {
    const config = readFileSync(resolve(root, 'packages/client/src/config.ts'), 'utf8')
    const clientVersion = /export const CLIENT_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(config)?.[1]
    if (clientVersion !== manifest.version) errors.push(`${manifest.name}: CLIENT_VERSION is ${clientVersion ?? 'missing'}, package is ${manifest.version}`)
  }
  const readmePath = resolve(root, 'packages', dir, 'README.md')
  if (existsSync(readmePath)) {
    const markdown = readFileSync(readmePath, 'utf8').replace(/<!--[\s\S]*?-->/g, '')
    const heading = markdown.match(/^#[ \t]+[^\r\n]+/m)?.[0] ?? ''
    const shown = /`(\d+\.\d+\.\d+[^`]*)`/.exec(heading)?.[1]
    if (shown !== undefined && shown !== manifest.version) {
      errors.push(`${manifest.name}: README heading shows ${shown}, package is ${manifest.version}`)
    }
  }
  const manifestPath = `packages/${dir}/package.json`
  const existed = git('ls-tree', '--name-only', changeBase, '--', manifestPath) !== ''
  const previous = existed
    ? (JSON.parse(git('show', `${changeBase}:${manifestPath}`)) as Manifest)
    : undefined
  const sourceChanged = sharedBuildChanged || sourceChanges.has(dir)
  const previousVersion = previous === undefined ? undefined : semver(previous.version)
  const versionOrder = currentVersion !== undefined && previousVersion !== undefined
    ? compareVersions(currentVersion, previousVersion)
    : undefined
  if (previous !== undefined && previousVersion === undefined) errors.push(`${manifest.name}: baseline version is not valid semver: ${previous.version}`)
  if (versionOrder !== undefined && versionOrder < 0) errors.push(`${manifest.name}: version must increase, ${previous!.version} -> ${manifest.version} is a downgrade`)
  if (previous !== undefined && previous.version !== manifest.version && versionOrder === 0) {
    errors.push(
      `${manifest.name}: version must have higher SemVer precedence than ${previous.version}; build metadata alone does not constitute a release`,
    )
  }
  // Conditional export priority follows the property order in the manifest.
  const entryPointsChanged =
    previous !== undefined &&
    (!isDeepStrictEqual(previous.bin, manifest.bin) ||
      previous.main !== manifest.main ||
      previous.module !== manifest.module ||
      previous.types !== manifest.types ||
      JSON.stringify(previous.exports) !== JSON.stringify(manifest.exports))
  const dependenciesChanged =
    previous !== undefined &&
    runtimeSections.some((section) => !isDeepStrictEqual(previous[section] ?? {}, manifest[section] ?? {}))
  const packagingChanged = previous !== undefined && !isDeepStrictEqual(releaseManifest(previous), releaseManifest(manifest))
  const needsRelease = sourceChanged || dependenciesChanged || entryPointsChanged || packagingChanged
  if (previous && previous.version === manifest.version && needsRelease && versionOrder === 0) {
    errors.push(
      `${manifest.name}: source, production configuration or release manifest changed since the common ancestor with ${baseline}, but version has not increased from ${previous.version}`,
    )
  }
  if (!previous || previous.version !== manifest.version) {
    const changeReason = !previous
      ? 'new package'
      : sourceChanged
        ? 'source/config changes'
        : entryPointsChanged
          ? 'entry point changes'
          : dependenciesChanged
            ? 'dependency update'
            : packagingChanged
              ? 'release manifest changes'
              : 'manual version bump'
    releases.push(
      `${manifest.name}: ${previous?.version ?? '(new)'} -> ${manifest.version} (${changeReason})`,
    )
  }
}

for (const release of releases) console.log(release)
if (errors.length > 0) {
  for (const error of errors) console.error(error)
  process.exitCode = 1
} else {
  console.log(
    `Release version checks passed against ${baseline}: ${releases.length} packages, ${packages.length} workspace manifests.`,
  )
}
