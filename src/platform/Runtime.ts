import { Predicate } from "effect"

export type RuntimeName = "node" | "bun"

export const runtimeName: RuntimeName = Predicate.isString(process.versions.bun) ? "bun" : "node"

export const bunFlags = ["--no-env-file", "--no-install", "--config=/dev/null"]

export const runtimeFlags = runtimeName === "bun" ? bunFlags : ["--no-warnings"]
