import { Effect, Record } from "effect"
import type { EnvSource } from "./EnvSource.ts"
import { CurrentWorktree, Infra, type InfraSpec, make, type Run, Service, serviceRef, type Stack, urlOf, type Watch } from "./Stack.ts"

type ServiceDef<Names extends string, InfraNames extends string> = {
  readonly kind: "http" | "worker" | "task"
  readonly run: string | Run
  readonly watch?: Watch
  readonly cwd?: string
  readonly envFrom?: ReadonlyArray<EnvSource>
  readonly uses?: ReadonlyArray<NoInfer<InfraNames>>
  readonly after?: ReadonlyArray<NoInfer<Names>>
  readonly env?: (urls: Record.ReadonlyRecord<NoInfer<Names>, string>) => Record.ReadonlyRecord<string, string>
}

type Definition<InfraNames extends string, Names extends string> = {
  readonly name: string
  readonly infra: Record.ReadonlyRecord<InfraNames, InfraSpec>
  readonly services: Record.ReadonlyRecord<Names, ServiceDef<Names, InfraNames>>
}

const declareInfra = <InfraNames extends string>(infra: Record.ReadonlyRecord<InfraNames, InfraSpec>) =>
  Effect.forEach(Record.values(infra), (spec) => Infra(spec), { discard: true })

const urlsOf = Effect.fnUntraced(function* <Names extends string>(services: Record.ReadonlyRecord<Names, unknown>) {
  const worktree = yield* CurrentWorktree

  return Record.map(services, (_, name) => urlOf(worktree, name))
})

const readinessOf = <Names extends string, InfraNames extends string>(def: ServiceDef<Names, InfraNames>) => {
  if (def.kind === "http") return { route: true, ready: "healthy" as const }

  if (def.kind === "worker") return { ready: "started" as const }

  return { ready: "exited" as const }
}

const shapeOf = <Names extends string, InfraNames extends string>(def: ServiceDef<Names, InfraNames>) => ({
  ...readinessOf(def),
  ...(def.watch ? { watch: def.watch } : {})
})

export const defineStack = <const InfraNames extends string, const Names extends string>(
  definition: Definition<InfraNames, Names>
): Stack =>
  make(
    definition.name,
    Effect.gen(function* () {
      yield* declareInfra(definition.infra)
      const urls = yield* urlsOf(definition.services)

      yield* Effect.forEach(Record.toEntries(definition.services), ([name, def]) =>
        Effect.gen(function* () {
          const after = yield* Effect.forEach(def.after ?? [], (service) => serviceRef(service))

          return yield* Service.process(name, {
            ...shapeOf(def),
            run: def.run,
            cwd: def.cwd ?? ".",
            envFrom: def.envFrom ?? [],
            uses: (def.uses ?? []).map((infraName) => ({ infra: definition.infra[infraName].name })),
            after,
            env: def.env?.(urls) ?? {}
          })
        })
      )
    })
  )
