import { useAtomSet, useAtomValue } from "@effect/atom-react"
import { Array, Option, Result, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { useState } from "react"
import { ServiceName } from "../../src/Ids.ts"
import {
  distinctPids,
  formatCpu,
  formatMem,
  infraInstance,
  infraUrl,
  isInfraReady,
  ownPidsOf,
  runOf,
  serviceUrl,
  ServiceView,
  sharedCountOf,
  sharedLabel,
  type Snapshot,
  stateDetail,
  stateLabel,
  type UsageMap,
  usageOfPids,
  type WorktreeView
} from "../../src/Model.ts"
import { daemonLogAtom, restartAtom, stopAtom } from "./forkyard.ts"
import { counts, healthOf, keyColor, mainUrl, worktreeOrder } from "./format.ts"
import { go } from "./ui.tsx"

const collapsedKey = "forkyard.collapsed"

const decodeCollapsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

const readCollapsed = (): ReadonlyArray<string> => Option.getOrElse(decodeCollapsed(localStorage.getItem(collapsedKey)), () => [])

const toggled = (list: ReadonlyArray<string>, item: string) =>
  list.includes(item) ? list.filter((other) => other !== item) : [...list, item]

const sharedInfra = (worktrees: ReadonlyArray<WorktreeView>) => {
  const all = worktrees.flatMap((worktree) =>
    Array.filterMap(Object.entries(worktree.infra), ([name, view]) =>
      view.scope === "shared" ? Result.succeed({ name, view, key: `${name}|${infraInstance(view)}` }) : Result.failVoid
    )
  )

  return [...new Set(all.map((item) => item.key))].map((key) => {
    const users = all.filter((item) => item.key === key)

    return { ...users[0]!, users: users.length }
  })
}

const repoTone = (failed: number, busy: number) => {
  if (failed > 0) return "c-Failed"

  if (busy > 0) return "c-Starting"

  return "c-Ready"
}

const levelTone = (level: string) => {
  if (level === "Warn") return "c-Starting"

  if (level === "Error") return "c-Failed"

  return "faint"
}

const canRestart = ServiceView.match({ Http: () => true, Worker: () => true, Task: () => false })

const Processes = ({ worktree, usage }: { readonly worktree: WorktreeView; readonly usage: UsageMap }) => {
  const restart = useAtomSet(restartAtom)

  return (
    <div className="procs">
      {Object.entries(worktree.services).map(([name, view]) => {
        const run = runOf(view.state)
        const use = run ? usage[String(run.pid)] : undefined
        const url = serviceUrl(view)
        const shared = sharedLabel(view)
        const tone = shared ? "shared" : `c-${view.state._tag}`

        return (
          <div className="proc" key={name}>
            <span className={tone}>●</span>
            <span className={shared ? "shared" : ""}>{name}</span>
            <span className={tone}>{stateLabel(view.state)}</span>
            <span className="stat dim">{run ? `#${run.run}` : ""}</span>
            <span className={shared ? "stat shared" : "stat"}>{formatCpu(use)}</span>
            <span className={shared ? "stat shared" : "stat"}>{formatMem(use)}</span>
            <span className="proc-note">
              {shared ? <span className="shared">{shared} </span> : null}
              {url ? (
                <a href={url} target="_blank" rel="noreferrer">
                  {url.replace("http://", "")}
                </a>
              ) : (
                <span className="c-Failed">{stateDetail(view.state) ?? ""}</span>
              )}
            </span>
            {!canRestart(view) ? (
              <span />
            ) : (
              <button
                className="button small"
                title={`Restart ${name}`}
                onClick={() => restart({ id: worktree.id, service: ServiceName.make(name) })}
              >
                ↻
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

const Branch = ({
  worktree,
  usage,
  expanded,
  onExpand
}: {
  readonly worktree: WorktreeView
  readonly usage: UsageMap
  readonly expanded: boolean
  readonly onExpand: () => void
}) => {
  const stop = useAtomSet(stopAtom)
  const health = healthOf(worktree)
  const infra = Object.values(worktree.infra)
  const infraReady = infra.filter(isInfraReady).length
  const total = usageOfPids(usage, ownPidsOf(worktree))
  const url = mainUrl(worktree)

  return (
    <>
      <div className="branch-row" onClick={() => go(`wt/${worktree.id}`)}>
        <button
          className="expander"
          title={expanded ? "Hide processes" : "Show processes"}
          onClick={(event) => {
            event.stopPropagation()
            onExpand()
          }}
        >
          {expanded ? "▾" : "▸"}
        </button>
        <a className="branch-label" href={`#/wt/${worktree.id}`} onClick={(event) => event.stopPropagation()}>
          {worktree.branch}
        </a>
        <span className={`stat c-${health.state}`}>{health.label}</span>
        {sharedCountOf(worktree) > 0 ? <span className="stat shared">{sharedCountOf(worktree)} shared</span> : null}
        <span className={`stat ${infraReady === infra.length ? "dim" : "c-Starting"}`}>
          infra {infraReady}/{infra.length}
        </span>
        <span className="stat">{formatCpu(total)}</span>
        <span className="stat">{formatMem(total)}</span>
        {url ? (
          <a href={url} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()}>
            {url.replace("http://", "")}
          </a>
        ) : null}
        <span className="grow" />
        <button
          className="button danger small"
          onClick={(event) => {
            event.stopPropagation()
            stop(worktree.id)
          }}
        >
          ■ Stop
        </button>
      </div>
      {expanded ? <Processes worktree={worktree} usage={usage} /> : null}
    </>
  )
}

const Repo = ({
  project,
  worktrees,
  usage,
  open,
  onToggle,
  expanded,
  onExpand
}: {
  readonly project: string
  readonly worktrees: ReadonlyArray<WorktreeView>
  readonly usage: UsageMap
  readonly open: boolean
  readonly onToggle: () => void
  readonly expanded: ReadonlyArray<string>
  readonly onExpand: (id: string) => void
}) => {
  const all = worktrees.map(counts)
  const total = all.reduce((sum, item) => sum + item.total, 0)
  const settled = all.reduce((sum, item) => sum + item.settled, 0)
  const failed = all.reduce((sum, item) => sum + item.failed, 0)
  const busy = all.reduce((sum, item) => sum + item.busy, 0)
  const resources = usageOfPids(usage, distinctPids(worktrees))

  return (
    <div className="repo">
      <div className="repo-head" onClick={onToggle}>
        <button
          type="button"
          className="repo-toggle"
          aria-expanded={open}
          onClick={(event) => {
            event.stopPropagation()
            onToggle()
          }}
        >
          <span className="caret">{open ? "▾" : "▸"}</span>
          <span className="repo-name" style={{ color: keyColor(project) }}>
            {project}
          </span>
        </button>
        <span className="dim">
          {worktrees.length} {worktrees.length === 1 ? "branch" : "branches"}
        </span>
        <span className={`stat ${repoTone(failed, busy)}`}>
          {settled}/{total}
          {failed > 0 ? ` · ${failed} failed` : ""}
        </span>
        <span className="stat">{formatCpu(resources)}</span>
        <span className="stat">{formatMem(resources)}</span>
      </div>
      {open
        ? worktrees.map((worktree) => (
            <Branch
              key={worktree.id}
              worktree={worktree}
              usage={usage}
              expanded={expanded.includes(worktree.id)}
              onExpand={() => onExpand(worktree.id)}
            />
          ))
        : null}
    </div>
  )
}

const DaemonLog = () => {
  const result = useAtomValue(daemonLogAtom)
  const lines = AsyncResult.isSuccess(result) ? result.value : []

  return (
    <pre className="logview">
      {lines.slice(-200).map((line, index) => (
        <div key={index}>
          <span className={levelTone(line.level)}>{line.level.padEnd(6)}</span>
          <span className="dim">{line.message}</span>
        </div>
      ))}
    </pre>
  )
}

export const Home = ({ snapshot, usage }: { readonly snapshot: Snapshot; readonly usage: UsageMap }) => {
  const worktrees = Object.values(snapshot).sort(worktreeOrder)
  const projects = [...new Set(worktrees.map((worktree) => worktree.project))]
  const shared = sharedInfra(worktrees)
  const [collapsed, setCollapsed] = useState<ReadonlyArray<string>>(readCollapsed)
  const [expanded, setExpanded] = useState<ReadonlyArray<string>>([])

  const toggle = (project: string) => {
    const next = toggled(collapsed, project)
    localStorage.setItem(collapsedKey, JSON.stringify(next))
    setCollapsed(next)
  }

  return (
    <div className="page">
      <div className="home">
        <div className="panel home-table">
          <h2>Worktrees</h2>
          <div className="scroll tree">
            {projects.map((project) => (
              <Repo
                key={project}
                project={project}
                worktrees={worktrees.filter((worktree) => worktree.project === project)}
                usage={usage}
                open={!collapsed.includes(project)}
                onToggle={() => toggle(project)}
                expanded={expanded}
                onExpand={(id) => setExpanded((current) => toggled(current, id))}
              />
            ))}
            {worktrees.length === 0 ? <p className="empty">Nothing running. Run forkyard up in a checkout.</p> : null}
          </div>
        </div>
        <div className="home-side">
          <div className="panel">
            <h2>Shared infra</h2>
            <div className="scroll">
              {shared.map((item) => (
                <div className="infra-row" key={item.key}>
                  <span className={`c-${item.view._tag}`}>●</span>
                  <span className="name">
                    {infraUrl(item.view) ? (
                      <a href={infraUrl(item.view)} target="_blank" rel="noreferrer">
                        {item.name}
                      </a>
                    ) : (
                      item.name
                    )}
                  </span>
                  <span className="dim">used by {item.users}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="panel">
            <h2>forkyard log</h2>
            <DaemonLog />
          </div>
        </div>
      </div>
    </div>
  )
}
