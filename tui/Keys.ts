import type { Key } from "ink"

const isInterrupt = (input: string, key: Key) => key.ctrl && input === "c"

export const isQuit = (input: string, key: Key) => input === "q" || isInterrupt(input, key)

export const isErase = (key: Key) => key.backspace || key.delete
