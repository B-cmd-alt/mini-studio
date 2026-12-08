import type { MediaKind } from '../domain/types.ts'
import { StudioError } from '../util/errors.ts'
import type { Model, Provider } from './types.ts'

// The only place that maps a model id to the code that serves it. Adding a
// vendor means writing a Provider and registering it here with its models.
export class Registry {
  private readonly models = new Map<string, Model>()
  private readonly providers = new Map<string, Provider>()

  register(provider: Provider, models: readonly Model[]): this {
    this.providers.set(provider.name, provider)
    for (const model of models) {
      if (model.vendor !== provider.name) {
        throw new StudioError('config', `Model ${model.id} belongs to ${model.vendor}, not ${provider.name}`)
      }
      this.models.set(model.id, model)
    }
    return this
  }

  listModels(kind?: MediaKind): Model[] {
    return [...this.models.values()].filter((model) => !kind || model.kind === kind)
  }

  model(id: string): Model {
    const model = this.models.get(id)
    if (!model) {
      const known = [...this.models.keys()].join(', ')
      throw new StudioError('unknown_model', `Unknown model "${id}". Available: ${known}`)
    }
    return model
  }

  providerFor(model: Model): Provider {
    const provider = this.providers.get(model.vendor)
    if (!provider) throw new StudioError('config', `No provider registered for vendor "${model.vendor}"`)
    return provider
  }
}
