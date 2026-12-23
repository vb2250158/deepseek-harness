/** Shared projection of the live LLM registry into the browser model catalog. */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-auxiliary-model'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-settings'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import type { Context } from '@deepseek-ai/cordis'
import type {
  ModelCatalog,
  ModelCatalogSelection,
  ModelReasoning,
} from './types.ts'

/** Provider discovery reused within a catalog generation. */
interface ModelGroups {
  readonly catalog: Pick<ModelCatalog, 'routableProviders' | 'groups' | 'failures'>
  readonly listings: ReadonlyMap<string, ModelCatalog['groups'][number]['models'] | null>
}

/**
 * Build the browser model catalog's provider groups without requiring a Session.
 * @param ctx - Host context carrying the live LLM registry.
 * @returns non-empty provider groups, isolated failures, and listings used to preview automatic routes.
 */
async function buildModelGroups(ctx: Context): Promise<ModelGroups> {
  const providers = ctx.llm.listProviders()
  const catalog = await Promise.all(providers.map(async (provider) => {
    try {
      const models = await ctx.llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async (model) => {
        const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
        let reasoning: ModelReasoning | undefined
        if (resolved.reasoning !== undefined) {
          reasoning = {
            efforts: resolved.reasoning.efforts.map(effort => ({
              id: effort.id,
              name: effort.name,
              ...(effort.description === undefined ? {} : { description: effort.description }),
            })),
            ...(resolved.reasoning.defaultEffort === undefined
              ? {}
              : { defaultEffort: resolved.reasoning.defaultEffort }),
          }
        }
        return {
          id: model.id,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(model.badge === undefined ? {} : { badge: model.badge }),
        }
      }))
      return {
        kind: 'group' as const,
        group: { id: provider.id, name: provider.name, models: entries },
      }
    } catch (error) {
      return {
        kind: 'failure' as const,
        failure: {
          id: provider.id,
          name: provider.name,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }))
  const groups = catalog.flatMap(item => item.kind === 'group' ? [item.group] : [])
    .filter(group => group.models.length > 0)
  return {
    catalog: {
      routableProviders: groups.map(group => group.id),
      groups,
      failures: catalog.flatMap(item => item.kind === 'failure' ? [item.failure] : []),
    },
    listings: new Map(catalog.map(item => item.kind === 'group'
      ? [item.group.id, item.group.models]
      : [item.failure.id, null])),
  }
}

/**
 * Check configured provider API-key references independently of model availability.
 * @param ctx - Host registry, settings, and credential services.
 * @returns whether any API-key provider has a configured credential.
 */
async function hasProviderApiKey(ctx: Context): Promise<boolean> {
  const settings = ctx.get('settings')
  const credentials = ctx.get('credentials')
  if (settings === undefined || credentials === undefined) {
    throw new RemoteError('models/provider-credentials-unavailable', 'provider credentials are unavailable', {})
  }
  const namespaces = settings.describe({ redactSecrets: true })
  for (const provider of ctx.llm.listConfigurableProviders()) {
    if (provider.provider === 'deepseek-account') continue
    let profile = namespaces.find(namespace => namespace.ns === provider.settingsNs)?.value
    for (const key of provider.settingsPath) {
      profile = typeof profile === 'object' && profile !== null ? Reflect.get(profile, key) : undefined
    }
    if (typeof profile !== 'object' || profile === null) continue
    const ref: unknown = Reflect.get(profile, 'apiKeyEnv')
    if (typeof ref === 'string' && ref.length > 0
      && (await credentials.describe(credentialRef(ref))).configured) return true
  }
  return false
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host model catalog and default-selection commands. */
    modelController: ModelController
  }
}

/** Global model selection API over the LLM registry and the configured Agent default. */
export class ModelController extends TypertRemoteService {
  static inject = ['llm', 'agentDefaultModel']

  private catalogRead: {
    selection: ModelCatalogSelection
    promise: Promise<ModelCatalog>
  } | undefined
  private groupsRead: { generation: number; promise: Promise<ModelGroups> } | undefined
  private catalogGeneration = 0

  /** @param ctx - Host context containing the model and configuration services. */
  constructor(ctx: Context) {
    super(ctx, 'modelController', { namespace: 'models' })
    const invalidateCatalog = (): void => {
      this.catalogGeneration++
      this.catalogRead = undefined
      this.groupsRead = undefined
    }
    // A saved default is a model *choice*, not model *capability*: it rides along
    // with each read instead of forcing every provider and model through the
    // adapters again. Selecting a model writes the profile, so without this the
    // catalog was rebuilt on each switch — the cost that made switching slow.
    const onSettingsChanged = (ns: SettingsNamespace): void => {
      if (ns === this.ctx.get('agentDefaultModel')?.entryId) {
        this.catalogRead = undefined
        return
      }
      invalidateCatalog()
    }
    ctx.on('auxiliary-model/changed', () => { this.catalogRead = undefined })
    ctx.on('llm/adapters-updated', invalidateCatalog)
    ctx.on('llm/models-updated', invalidateCatalog)
    ctx.on('settings/document-updated', onSettingsChanged)
    ctx.on('credentials/record-updated', invalidateCatalog)
    ctx.on('credentials/reference-updated', invalidateCatalog)
    ctx.effect(() => invalidateCatalog, 'model-controller.catalog')
  }

  /**
   * Make the default an account model after login when no provider API key is configured.
   * A saved default naming a listed account model is retained with its reasoning effort.
   * @returns after saving the first available model or retaining the existing default.
   */
  @Remote
  async initializeDefaultModel(): Promise<void> {
    const provider = 'deepseek-account'
    if (await hasProviderApiKey(this.ctx)) return
    const catalog = await this.catalog()
    const models = catalog.groups.find(group => group.id === provider)?.models ?? []
    const model = models[0]
    if (model === undefined) throw new RemoteError('models/provider-models-unavailable',
      `provider "${provider}" has no available models`, { provider })
    const saved = this.ctx.agentDefaultModel.currentSelection()
    if (saved.provider === provider && models.some(listed => listed.id === saved.model)) return
    const selection = { provider, model: model.id,
      ...model.reasoning?.defaultEffort === undefined ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(model.reasoning.defaultEffort) },
    }
    await this.ctx.agentDefaultModel.saveSelection(selection)
  }

  /**
   * Describe every currently routable model, sharing only concurrent reads with the same default.
   * Provider groups are read once per catalog generation: the saved default is
   * attached to each reply, so a switch never re-resolves a provider or model.
   * @returns the deployment default, provider groups and failures, and active auxiliary model tasks when available.
   */
  @Remote
  catalog(): Promise<ModelCatalog> {
    const selection = { ...this.ctx.agentDefaultModel.currentSelection() }
    const current = this.catalogRead
    if (current !== undefined && current.selection.provider === selection.provider
      && current.selection.model === selection.model && current.selection.reasoningEffort === selection.reasoningEffort) {
      return current.promise
    }
    // Captured before the build: provider code can invalidate synchronously
    // while reading, and its invalidation must win over this read.
    const generation = this.catalogGeneration
    const promise = this.groups().then(({ catalog, listings }) => {
      const auxiliary = this.ctx.get('auxiliaryModel')
      return {
        ...catalog,
        default: { ...selection },
        ...auxiliary === undefined ? {} : {
          auxiliarySlots: auxiliary.list(),
          auxiliaryAutomatic: auxiliary.previewAutomatic(listings),
        },
      }
    })
    if (generation === this.catalogGeneration) {
      const entry = { selection, promise }
      this.catalogRead = entry
      void promise.then(() => {
        if (this.catalogRead === entry) this.catalogRead = undefined
      }, () => {
        if (this.catalogRead === entry) this.catalogRead = undefined
      })
    }
    return promise
  }

  /**
   * Read provider groups once per catalog generation, sharing concurrent reads.
   * A provider that failed is left out of the cache so a later read retries it;
   * a rejected build is never retained.
   */
  private groups(): Promise<ModelGroups> {
    const current = this.groupsRead
    if (current !== undefined && current.generation === this.catalogGeneration) return current.promise
    const generation = this.catalogGeneration
    const entry = { generation, promise: buildModelGroups(this.ctx) }
    this.groupsRead = entry
    const settle = (): void => {
      if (this.groupsRead !== entry) return
      const cached = entry.promise
      void cached.then((groups) => {
        if (this.groupsRead === entry && groups.catalog.failures.length > 0) this.groupsRead = undefined
      }, () => {
        if (this.groupsRead === entry) this.groupsRead = undefined
      })
    }
    settle()
    return entry.promise
  }
}
