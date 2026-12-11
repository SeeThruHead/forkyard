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
