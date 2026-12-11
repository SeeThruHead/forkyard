import { Array, Effect, Graph, Option, Result, Schema } from "effect"
import { Node } from "./Stack.ts"

export class PlanError extends Schema.TaggedError<PlanError>()("PlanError", {
  message: Schema.String
}) {}

export const nodeName = Node.$match({ Service: (service): string => service.name, Infra: (infra): string => infra.spec.name })

const dependencies = Node.$match({
  Service: (service): ReadonlyArray<string> => [...service.uses, ...service.after],
  Infra: (): ReadonlyArray<string> => []
})

const calls = Node.$match({ Service: (service): ReadonlyArray<string> => service.calls, Infra: (): ReadonlyArray<string> => [] })

const unknownDependencies = (nodes: ReadonlyArray<Node>) => {
  const names = nodes.map(nodeName)

  return nodes.flatMap((node) => [
    ...Array.filterMap(dependencies(node), (dep) =>
      names.includes(dep) ? Result.failVoid : Result.succeed(`${nodeName(node)} needs ${dep}`)
    ),
    ...Array.filterMap(calls(node), (callee) =>
      names.includes(callee) ? Result.failVoid : Result.succeed(`${nodeName(node)} calls ${callee}`)
    )
  ])
}

type Edge = { readonly from: string; readonly to: string }

const edgesOf = (nodes: ReadonlyArray<Node>): ReadonlyArray<Edge> =>
  nodes.flatMap((node) => dependencies(node).map((dep) => ({ from: dep, to: nodeName(node) })))

const indexedEdge = (index: ReadonlyMap<string, Graph.NodeIndex>, { from, to }: Edge) => {
  const source = index.get(from)
  const target = index.get(to)

  if (source === undefined) return []

  if (target === undefined) return []

  return [[source, target] as const]
}

const dependencyGraph = (nodes: ReadonlyArray<Node>) =>
  Graph.directed<string, "needs">((mutable) => {
    const index = new Map(nodes.map((node) => [nodeName(node), Graph.addNode(mutable, nodeName(node))] as const))

    edgesOf(nodes)
      .flatMap((edge) => indexedEdge(index, edge))
      .forEach(([source, target]) => Graph.addEdge(mutable, source, target, "needs"))
  })

const cyclePath = (graph: Graph.DirectedGraph<string, "needs">) =>
  Graph.findCycle(graph).pipe(
    Option.map((cycle) => cycle.path.map((index) => Graph.getNode(graph, index).pipe(Option.getOrElse(() => "?"))))
  )

export const plan = Effect.fn("Plan.plan")(function* (nodes: ReadonlyArray<Node>) {
  const missing = unknownDependencies(nodes)

  if (Array.isReadonlyArrayNonEmpty(missing)) return yield* new PlanError({ message: `Unknown dependencies: ${missing.join(", ")}` })

  const graph = dependencyGraph(nodes)
  const cycle = cyclePath(graph)

  if (Option.isSome(cycle)) return yield* new PlanError({ message: `Dependency cycle: ${cycle.value.join(" -> ")}` })

  return {
    graph,
    order: [...Graph.values(Graph.topo(graph))],
    mermaid: Graph.toMermaid(graph, { nodeLabel: (name) => name, edgeLabel: () => "" })
  }
})
