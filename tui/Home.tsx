import { Box, Text, useInput } from "ink"
import { Array, Data, Result } from "effect"
import { useState } from "react"
import type { WorktreeId } from "../src/Ids.ts"
import {
  distinctPids,
  formatCpu,
  formatMem,
  infraInstance,
  isInfraReady,
  ownPidsOf,
  runOf,
  serviceUrl,
  type ServiceView,
  sharedCountOf,
  sharedLabel,
  type Snapshot,
  stateDetail,
  stateLabel,
  statePhase,
  usageFor,
  type UsageMap,
  usageOfPids,
  type WorktreeView
} from "../src/Model.ts"
import type { Line } from "./Feeds.ts"
import { ButtonBar } from "./ButtonBar.tsx"
import { clickedButton, isClick, isMouseInput, isWheel, isWheelDown, type Mouse, place, useMouse } from "./Mouse.ts"
import { keyColor, stateColor, theme } from "./Theme.ts"

type Props = {
  readonly snapshot: Snapshot
  readonly usage: UsageMap
  readonly daemon: ReadonlyArray<Line>
  readonly rows: number
  readonly onOpen: (id: WorktreeId) => void
  readonly onStop: (id: WorktreeId) => void
  readonly onDashboard: () => void
  readonly onQuit: () => void
}

const bottomHeight = 12
const firstRow = 3

const branchOrder = (a: WorktreeView, b: WorktreeView) => {
  if (a.project !== b.project) return a.project.localeCompare(b.project)

  if (a.branch === "main") return -1

  if (b.branch === "main") return 1

  return a.branch.localeCompare(b.branch)
}

const counts = (worktree: WorktreeView) => {
  const phases = Object.values(worktree.services).map((view) => statePhase(view.state))

  return {
    total: phases.length,
    settled: phases.filter((phase) => phase === "up").length,
    failed: phases.filter((phase) => phase === "failed").length,
    busy: phases.filter((phase) => phase === "busy").length
  }
}

const mainUrl = (worktree: WorktreeView) => {
  const http = Object.entries(worktree.services).flatMap(([name, view]) => {
    const url = serviceUrl(view)

    return url ? [[name, url] as const] : []
  })

  const preferred = http.find(([name]) => ["portal", "web", "shop", "app", "console", "api"].includes(name)) ?? http[0]

  return preferred?.[1].replace("http://", "") ?? ""
}

const pad = (text: string, width: number) => (text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width))

const healthOf = (worktree: WorktreeView) => {
  const { total, settled, failed, busy } = counts(worktree)

  if (failed > 0) return { color: theme.failed, label: `${settled}/${total} · ${failed} failed` }

  if (busy > 0) return { color: theme.starting, label: `${settled}/${total} · ${busy} starting` }

  return { color: theme.ready, label: `${settled}/${total} ready` }
}

type Row = Data.TaggedEnum<{
  Repo: { readonly project: string; readonly worktrees: ReadonlyArray<WorktreeView>; readonly open: boolean }
  Branch: { readonly worktree: WorktreeView; readonly expanded: boolean }
  Process: { readonly worktree: WorktreeView; readonly name: string; readonly view: ServiceView }
}>

const Row = Data.taggedEnum<Row>()

type BranchRow = Data.TaggedEnum.Value<Row, "Branch">

const branchRowOf = Row.$match({
  Repo: (): BranchRow | undefined => undefined,
  Branch: (row) => row,
  Process: () => undefined
})

const worktreeOfRow = Row.$match({
  Repo: (): WorktreeView | undefined => undefined,
  Branch: ({ worktree }) => worktree,
  Process: ({ worktree }) => worktree
})

const rowsOf = (
  worktrees: ReadonlyArray<WorktreeView>,
  collapsed: ReadonlyArray<string>,
  expanded: ReadonlyArray<string>
): ReadonlyArray<Row> =>
  [...new Set(worktrees.map((worktree) => worktree.project))].flatMap((project) => {
    const members = worktrees.filter((worktree) => worktree.project === project)
    const open = !collapsed.includes(project)

    const branches = open
      ? members.flatMap((worktree): ReadonlyArray<Row> => {
          const isExpanded = expanded.includes(worktree.id)

          const processes = isExpanded
            ? Object.entries(worktree.services).map(([name, view]): Row => Row.Process({ worktree, name, view }))
            : []

          return [Row.Branch({ worktree, expanded: isExpanded }), ...processes]
        })
      : []

    return [Row.Repo({ project, worktrees: members, open }), ...branches]
  })

const rowKey = Row.$match({
  Repo: ({ project }): string => project,
  Branch: ({ worktree }) => worktree.id,
  Process: ({ worktree, name }) => `${worktree.id}/${name}`
})

const toggled = (list: ReadonlyArray<string>, item: string) =>
  list.includes(item) ? list.filter((other) => other !== item) : [...list, item]

const repoTone = (worktrees: ReadonlyArray<WorktreeView>) => {
  const all = worktrees.map(counts)
  const failed = all.reduce((sum, item) => sum + item.failed, 0)
  const settled = all.reduce((sum, item) => sum + item.settled, 0)
  const total = all.reduce((sum, item) => sum + item.total, 0)

  if (failed > 0) return { color: theme.failed, label: `${settled}/${total} · ${failed} failed` }

  if (settled < total) return { color: theme.starting, label: `${settled}/${total}` }

  return { color: theme.ready, label: `${settled}/${total}` }
}

type LineProps<Tag extends Row["_tag"]> = {
  readonly row: Data.TaggedEnum.Value<Row, Tag>
  readonly usage: UsageMap
  readonly background: { readonly backgroundColor?: string }
}

const RepoLine = ({ row, usage, background }: LineProps<"Repo">) => {
  const tone = repoTone(row.worktrees)
  const resources = usageOfPids(usage, distinctPids(row.worktrees))

  return (
    <Text wrap="truncate" {...background}>
      <Text color={theme.muted}>{row.open ? "▾ " : "▸ "}</Text>
      <Text bold color={keyColor(row.project)}>
        {row.project}
      </Text>
      <Text color={theme.muted}>{`  ${row.worktrees.length} ${row.worktrees.length === 1 ? "branch" : "branches"}  `}</Text>
      <Text color={tone.color}>{`${tone.label}  `}</Text>
      <Text color={theme.text}>{`${formatCpu(resources)}  ${formatMem(resources)}`}</Text>
    </Text>
  )
}

const BranchLine = ({ row, usage, background }: LineProps<"Branch">) => {
  const { color, label } = healthOf(row.worktree)
  const infra = Object.values(row.worktree.infra)
  const infraReady = infra.filter(isInfraReady).length
  const resources = usageOfPids(usage, ownPidsOf(row.worktree))

  return (
    <Text wrap="truncate" {...background}>
      <Text color={theme.muted}>{row.expanded ? "  ▾ " : "  ▸ "}</Text>
      <Text bold color={theme.text}>
        {pad(row.worktree.branch, 22)}
      </Text>
      <Text color={color}>{pad(label, 20)}</Text>
      <Text color={theme.shared}>{pad(sharedCountOf(row.worktree) > 0 ? `${sharedCountOf(row.worktree)} shared` : "", 11)}</Text>
      <Text color={infraReady === infra.length ? theme.muted : theme.starting}>{pad(`infra ${infraReady}/${infra.length}`, 13)}</Text>
      <Text color={theme.text}>{pad(formatCpu(resources), 6)}</Text>
      <Text color={theme.text}>{pad(formatMem(resources), 7)}</Text>
      <Text color={theme.accent}>{mainUrl(row.worktree)}</Text>
    </Text>
  )
}

const ProcessLine = ({ row, usage, background }: LineProps<"Process">) => {
  const run = runOf(row.view.state)
  const use = run ? usageFor(usage, run.pid) : undefined
  const shared = sharedLabel(row.view)
  const url = serviceUrl(row.view)?.replace("http://", "")
  const note = [shared, url ?? stateDetail(row.view.state) ?? ""].filter(Boolean).join("  ")
  const tone = shared ? theme.shared : stateColor(row.view.state)
  const figures = shared ? theme.shared : theme.text

  return (
    <Text wrap="truncate" {...background}>
      <Text color={tone}>{"      ● "}</Text>
      <Text color={shared ? theme.shared : theme.text}>{pad(row.name, 22)}</Text>
      <Text color={tone}>{pad(stateLabel(row.view.state), 11)}</Text>
      <Text color={theme.muted}>{pad(run ? `#${run.run}` : "", 6)}</Text>
      <Text color={figures}>{pad(formatCpu(use), 6)}</Text>
      <Text color={figures}>{pad(formatMem(use), 7)}</Text>
      <Text color={statePhase(row.view.state) === "failed" ? theme.failed : theme.accent}>{note}</Text>
    </Text>
  )
}

type RowProps = { readonly row: Row; readonly usage: UsageMap; readonly selected: boolean }

const RowLine = ({ row, usage, selected }: RowProps) => {
  const background = selected ? { backgroundColor: theme.selectedBg } : {}

  return Row.$match(row, {
    Repo: (repo) => <RepoLine row={repo} usage={usage} background={background} />,
    Branch: (branch) => <BranchLine row={branch} usage={usage} background={background} />,
    Process: (process) => <ProcessLine row={process} usage={usage} background={background} />
  })
}

const sharedInfra = (worktrees: ReadonlyArray<WorktreeView>) => {
  const all = worktrees.flatMap((worktree) =>
    Array.filterMap(Object.entries(worktree.infra), ([name, view]) =>
      view.scope === "shared" ? Result.succeed({ name, view, worktree: worktree.id }) : Result.failVoid
    )
  )

  const keyOf = (item: (typeof all)[number]) => `${item.name}|${infraInstance(item.view)}`

  return [...new Set(all.map(keyOf))].map((key) => {
    const users = all.filter((item) => keyOf(item) === key)

    return { ...users[0]!, users: users.length }
  })
}

export const Home = ({ snapshot, usage, daemon, rows, onOpen, onStop, onDashboard, onQuit }: Props) => {
  const [selected, setSelected] = useState(0)
  const [collapsed, setCollapsed] = useState<ReadonlyArray<string>>([])
  const [expanded, setExpanded] = useState<ReadonlyArray<string>>([])
  const worktrees = Object.values(snapshot).sort(branchOrder)
  const list = rowsOf(worktrees, collapsed, expanded)
  const total = usageOfPids(usage, distinctPids(worktrees))
  const processes = worktrees.reduce((sum, worktree) => sum + Object.keys(worktree.services).length, 0)
  const index = Math.min(selected, Math.max(0, list.length - 1))
  const current = list[index]
  const listRows = Math.max(3, rows - firstRow - bottomHeight)
  const offset = Math.max(0, index - (listRows - 1))
  const shared = sharedInfra(worktrees)

  const move = (step: number) => setSelected(Math.max(0, Math.min(list.length - 1, index + step)))

  const activate = (row: Row | undefined) => {
    if (!row) return
    Row.$match(row, {
      Repo: ({ project }) => setCollapsed((all) => toggled(all, project)),
      Branch: ({ worktree }) => onOpen(worktree.id),
      Process: ({ worktree }) => onOpen(worktree.id)
    })
  }

  const toggleExpanded = (branch: BranchRow) => setExpanded((all) => toggled(all, branch.worktree.id))

  const expand = (row: Row | undefined, open: boolean) => {
    const branch = row && branchRowOf(row)

    if (!branch) return

    if (branch.expanded === open) return
    toggleExpanded(branch)
  }

  const toggleCurrent = () => {
    const branch = current && branchRowOf(current)

    if (branch) toggleExpanded(branch)
  }

  const stop = () => {
    const worktree = current && worktreeOfRow(current)

    if (worktree) onStop(worktree.id)
  }

  const buttons = place([
    { label: " ⏎ open ", action: () => activate(current) },
    { label: " ■ stop ", action: stop },
    { label: " ↗ dashboard ", action: onDashboard },
    { label: " q quit ", action: onQuit }
  ])

  const onMouse = (event: Mouse) => {
    if (isWheel(event)) return move(isWheelDown(event) ? 1 : -1)

    if (!isClick(event)) return

    if (event.y === rows) return clickedButton(buttons, event.x)?.action()

    if (event.y < firstRow || event.y >= firstRow + listRows) return
    const at = offset + event.y - firstRow
    const row = list[at]

    if (!row) return
    setSelected(at)
    const branch = branchRowOf(row)

    if (branch && event.x <= 7) return toggleExpanded(branch)
    activate(row)
  }

  useMouse(onMouse)

  useInput((input, key) => {
    if (isMouseInput(input)) return

    if (input === "q" || (key.ctrl && input === "c")) return onQuit()

    if (key.upArrow || input === "k") return move(-1)

    if (key.downArrow || input === "j") return move(1)

    if (key.rightArrow || input === "l") return expand(current, true)

    if (key.leftArrow || input === "h") return expand(current, false)

    if (input === " ") return toggleCurrent()

    if (key.return) return activate(current)

    if (input === "s") return stop()

    if (input === "d") return onDashboard()
  })

  return (
    <Box flexDirection="column" height={rows}>
      <Text wrap="truncate">
        <Text bold color={theme.accent}>
          forkyard{"  "}
        </Text>
        <Text color={theme.text}>
          {`${worktrees.length} worktrees · ${new Set(worktrees.map((worktree) => worktree.project)).size} repos · ${processes} processes`}
        </Text>
        <Text color={theme.muted}>{`   CPU ${formatCpu(total)}   memory ${formatMem(total)}`}</Text>
      </Text>
      <Box flexDirection="column" flexGrow={1} borderStyle="round" borderColor={theme.border} paddingX={1} overflow="hidden">
        {worktrees.length === 0 ? <Text color={theme.muted}>Nothing running. Run forkyard up in a checkout.</Text> : null}
        {list.slice(offset, offset + listRows).map((row, at) => (
          <RowLine key={rowKey(row)} row={row} usage={usage} selected={at + offset === index} />
        ))}
      </Box>
      <Box height={bottomHeight}>
        <Box width={48} flexShrink={0} flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1} overflow="hidden">
          <Text bold color={theme.text}>
            shared infra
          </Text>
          {shared.slice(0, bottomHeight - 3).map((item) => (
            <Text key={`${item.name}${item.worktree}`} wrap="truncate">
              <Text color={stateColor(item.view)}>● </Text>
              <Text color={theme.text}>{pad(item.name, 20)}</Text>
              <Text color={theme.muted}>used by {item.users}</Text>
            </Text>
          ))}
        </Box>
        <Box flexGrow={1} flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1} overflow="hidden">
          <Text bold color={theme.text}>
            forkyard log
          </Text>
          {daemon.slice(-(bottomHeight - 3)).map((line, at) => (
            <Text key={at} color={theme.muted} wrap="truncate">
              {line.text}
            </Text>
          ))}
        </Box>
      </Box>
      <ButtonBar buttons={buttons} note="⏎ open · → expand · ← collapse · click ▸ to expand" />
    </Box>
  )
}
