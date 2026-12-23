/** Recorded ACP protocol behavior through the shipped `dsh --profile acp` interface. */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import { snapshotGitBashDirectory } from '../../scripts/snapshot-shell-path.ts'
import {
  defineAcpSnapshotSuite,
  parseSnapshotManifest,
  sessionFixtureNames,
  snapshotFixtureDirectory,
  snapshotCrossProfileSidecar,
  type Scenario,
  type SnapshotSuiteOptions,
} from '@deepseek-ai/dsh-session-snapshot'

const snapshotBashBin = snapshotGitBashDirectory()
const corpusDir = fileURLToPath(new URL('./', import.meta.url))

function snapshotMode(value: string | undefined): SnapshotSuiteOptions['mode'] {
  switch (value) {
    case undefined:
    case '':
    case 'replay': return 'replay'
    case 'record': return 'record'
    case 'refresh': return 'refresh'
    default: throw new Error(`unknown DSH_SNAPSHOT mode: ${value}`)
  }
}

const controllerCases: readonly {
  readonly name: string
  readonly hasModelTurn: boolean
  readonly configPath?: string
  readonly cwdTextLength?: number
}[] = [
  { name: 'handshake', hasModelTurn: false },
  { name: 'reject-extra-dirs', hasModelTurn: false },
  { name: 'cancel', hasModelTurn: true },
  { name: 'cancel-tool-calls', hasModelTurn: true },
  { name: 'escalation-approved', hasModelTurn: true },
  { name: 'escalation-rejected', hasModelTurn: true },
  { name: 'fs-escalation-approved', hasModelTurn: true },
  { name: 'fs-same-mode', hasModelTurn: true },
  {
    name: 'image-compaction',
    hasModelTurn: true,
    configPath: join(corpusDir, 'image-compaction', 'cordis.yml'),
    // The compacted range holds the runtime-context message, so its token estimate follows the cwd text.
    cwdTextLength: 192,
  },
] as const

function localScenarioSource(source: string | undefined): string | undefined {
  return source?.includes('/') === false ? source : undefined
}

const scenarios: Scenario[] = controllerCases.map((controller) => {
  const originalDirectory = join(corpusDir, controller.name)
  const originalPath = join(originalDirectory, 'snapshot.yml')
  const originalManifest = parseSnapshotManifest(readFileSync(originalPath, 'utf8'), originalPath)
  const fixtureDirectory = snapshotFixtureDirectory(originalDirectory, originalManifest)
  const manifestPath = join(fixtureDirectory, 'snapshot.yml')
  const manifest = parseSnapshotManifest(readFileSync(manifestPath, 'utf8'), manifestPath)
  if (manifest.recording === undefined || manifest.header === undefined) {
    throw new Error(`${controller.name}: ACP snapshot manifest lacks recording or header metadata`)
  }
  const systemPromptSource = localScenarioSource(manifest.header.systemPromptSource)
  const toolSchemasSource = localScenarioSource(manifest.header.toolSchemasSource)
  const systemPromptFile = snapshotCrossProfileSidecar(corpusDir, manifest.header.systemPromptSource, 'system-prompt.expected.md')
  const toolSchemasFile = snapshotCrossProfileSidecar(corpusDir, manifest.header.toolSchemasSource, 'tool-schemas.expected.json')
  return {
    ...controller,
    fixtureDirectory,
    ...(systemPromptFile === undefined ? {} : { systemPromptFile }),
    ...(toolSchemasFile === undefined ? {} : { toolSchemasFile }),
    recorded: manifest.recording === 'live',
    ...(manifest.sessionFormat === undefined ? {} : { sessionFormat: manifest.sessionFormat }),
    ...(manifest.replay?.override === true ? { overridden: true } : {}),
    ...(manifest.header.pin === true ? { pinsHeader: true } : {}),
    ...(manifest.header.changes === undefined ? {} : { expectedHeaderChanges: manifest.header.changes }),
    ...(manifest.header.promptChanges === undefined ? {} : { expectedPromptChanges: manifest.header.promptChanges }),
    headerClass: manifest.header.class,
    ...(systemPromptSource === undefined ? {} : { systemPromptSource }),
    ...(toolSchemasSource === undefined ? {} : { toolSchemasSource }),
    ...(manifest.platform === 'posix' ? { posixOnly: true } : {}),
    ...(manifest.platform === 'pwsh' ? { pwshOnly: true } : {}),
    ...(controller.configPath === undefined ? {} : { configPath: join(fixtureDirectory, 'cordis.yml') }),
    ...(controller.cwdTextLength === undefined ? {} : { cwdTextLength: controller.cwdTextLength }),
    ...snapshotBashBin === undefined && manifest.permission === undefined && manifest.environment === undefined
      ? {}
      : {
          env: {
            ...manifest.environment,
            ...(snapshotBashBin === undefined ? {} : { PATH: `${snapshotBashBin};${process.env.PATH ?? ''}` }),
            ...(manifest.permission === undefined ? {} : { DSH_PERMISSION_MODE: manifest.permission }),
          },
        },
  }
})

defineAcpSnapshotSuite({
  agent: {
    binScript: fileURLToPath(new URL('../../apps/cli/src/bin.ts', import.meta.url)),
    configPath: fileURLToPath(new URL('./escalation-approved/cordis.yml', import.meta.url)),
    profile: 'acp',
    tsconfigPath: fileURLToPath(new URL('../../tsconfig.json', import.meta.url)),
  },
  snapshotsDir: corpusDir,
  scenarios,
  mode: snapshotMode(process.env.DSH_SNAPSHOT),
})

it('offloads images and commits a summary in the active image-compaction fixture', () => {
  const dir = scenarios.find(scenario => scenario.name === 'image-compaction')?.fixtureDirectory
  if (dir === undefined) throw new Error('The image-compaction fixture is missing')
  const [parent] = sessionFixtureNames(readdirSync(dir))
  if (parent === undefined) throw new Error('The image-compaction session is missing')
  const events = parseSessionLog(readFileSync(join(dir, parent), 'utf8'))
  const checkpoint = events.filter(event => event.type.startsWith('compaction/') || event.type === 'image/offload')
  expect(checkpoint.map(event => event.type)).toEqual([
    'compaction/start', 'image/offload', 'compaction/summary', 'compaction/end',
  ])
  expect(checkpoint.at(-1)?.data).not.toHaveProperty('error')
})
