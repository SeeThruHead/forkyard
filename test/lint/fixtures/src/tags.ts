import { Effect } from "effect"

type Light = { readonly _tag: "On" } | { readonly _tag: "Off" }

export const on: Light = { _tag: "On" }

export const isOn = (light: Light) => light._tag === "On"

export const label = (light: Light) => {
  switch (light._tag) {
    case "On":
      return "on"
    default:
      return "off"
  }
}

export const onNames = (lights: ReadonlyArray<Light & { readonly name: string }>) => lights.filter(isOn).map((light) => light.name)

export const merged = (envs: ReadonlyArray<Record<string, string>>) => envs.reduce((all, env) => ({ ...all, ...env }), {})

export const forced = (value: string) => value as unknown as number

export const appended = (names: ReadonlyArray<string>) =>
  names.reduce<ReadonlyArray<string>>((all, name) => {
    return [...all, name.trim()]
  }, [])

type Source = { readonly url: string } | { readonly path: string }

export const where = (source: Source) => ("url" in source ? source.url : source.path)

export const nested = (a: boolean, b: boolean) => {
  if (a) {
    if (b) return "both"
  }
  return "not both"
}

export const ladder = (n: number) => {
  if (n < 0) return "negative"
  else if (n === 0) return "zero"
  return "positive"
}

export const mixed = (a: boolean, b: boolean, c: boolean) => a || (b && c)

export const chosen = (a: boolean, b: boolean) => (a && b ? "both" : "not both")

export const first = (names: ReadonlyArray<string>) => names[0]!

export const crowded = (worktree: string, service: string, port: number) => `${worktree}/${service}:${port}`

export const nestedPipe = (value: Effect.Effect<number>) =>
  value.pipe(Effect.flatMap((n) => Effect.succeed(n).pipe(Effect.map((m) => m + 1))))
