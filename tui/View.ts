import { Data } from "effect"
import type { AbsolutePath, WorktreeId } from "../src/Ids.ts"

export type View = Data.TaggedEnum<{
  Home: {}
  Worktree: { readonly id: WorktreeId }
  Checkout: { readonly root: AbsolutePath; readonly branch: string }
}>

export const View = Data.taggedEnum<View>()
