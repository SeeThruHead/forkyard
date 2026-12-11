import { useAtomSet, useAtomValue } from "@effect/atom-react"
import { Array, Result } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import { ownerOfInfra, ownerOfWorktree, type RunId, ServiceName, type WorktreeId } from "../../src/Ids.ts"
import {
  formatCpu,
  formatMem,
  infraLabel,
  infraUrl,
  InfraView,
  runOf,
  RunInfo,
  serviceUrl,
  type ServiceView,
  sharedLabel,
  stateDetail,
  stateLabel,
  type UsageMap,
  type WorktreeView
} from "../../src/Model.ts"
import { entriesOf, entryKey, serviceEntryOf, WorktreeEntry } from "../../src/WorktreeEntry.ts"
import { allLogsAtom, daemonLogAtom, envAtom, restartAtom, runLogAtom, runsAtom } from "./forkyard.ts"
import { keyColor } from "./format.ts"
import { go } from "./ui.tsx"

type Line = { readonly key: string; readonly text: string }

type Look = { readonly icon: string; readonly label: string; readonly state: string; readonly tone: string }

const lookOf = WorktreeEntry.$match({
  All: (): Look => ({ icon: "◆", label: "all output", state: "", tone: "" }),
  Processes: (): Look => ({ icon: "▦", label: "processes", state: "", tone: "" }),
  Daemon: (): Look => ({ icon: "⚙", label: "forkyard", state: "daemon", tone: "faint" }),
  Infra: ({ name, view }): Look => ({ icon: "◇", label: name, state: view.scope, tone: `c-${view._tag}` }),
  Service: ({ name, view }): Look => ({ icon: "●", label: name, state: stateLabel(view.state), tone: `c-${view.state._tag}` })
})

const Highlighted = ({ text, filter }: { readonly text: string; readonly filter: string }): ReactNode => {
  const at = filter === "" ? -1 : text.toLowerCase().indexOf(filter.toLowerCase())

  if (at === -1) return text

  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + filter.length)}</mark>
      {text.slice(at + filter.length)}
    </>
  )
}

const LogView = ({
  lines,
  filter,
  showKey
}: {
  readonly lines: ReadonlyArray<Line>
  readonly filter: string
  readonly showKey: boolean
}) => {
  const box = useRef<HTMLPreElement>(null)
  const [following, setFollowing] = useState(true)

  const visible = useMemo(
    () => lines.filter((line) => filter === "" || line.text.toLowerCase().includes(filter.toLowerCase())),
    [lines, filter]
  )

  useEffect(() => {
    if (following) box.current?.scrollTo({ top: box.current.scrollHeight })
  }, [visible.length, following])

  const onScroll = () => {
    const element = box.current

    if (!element) return
    setFollowing(element.scrollHeight - element.scrollTop - element.clientHeight < 40)
  }

  if (visible.length === 0) return <p className="empty">{filter ? `No lines match "${filter}".` : "No output yet."}</p>

  return (
    <pre className="logview" ref={box} onScroll={onScroll}>
      {visible.map((line, index) => (
        <div key={index} className={line.text.startsWith("── ") ? "separator" : undefined}>
          {showKey ? (
            <span className="key" style={{ color: keyColor(line.key) }}>
              {line.key}
            </span>
          ) : null}
          <Highlighted text={line.text} filter={filter} />
        </div>
      ))}
    </pre>
  )
}

const resultLines = <A,>(result: AsyncResult.AsyncResult<ReadonlyArray<A>, unknown>) => (AsyncResult.isSuccess(result) ? result.value : [])

const AllOutput = ({ worktree, filter }: { readonly worktree: WorktreeView; readonly filter: string }) => {
  const runs = Object.entries(worktree.services).flatMap(([name, view]) => {
    const run = runOf(view.state)

    return run ? [[name, run.runId] as const] : []
  })

  const lines = resultLines(useAtomValue(allLogsAtom(runs)))

  return <LogView lines={lines.map((line) => ({ key: line.key, text: line.line }))} filter={filter} showKey />
}

const RunOutput = ({ runId, filter }: { readonly runId: RunId; readonly filter: string }) => {
  const lines = resultLines(useAtomValue(runLogAtom(runId)))

  return <LogView lines={lines.map((line) => ({ key: "", text: line.line }))} filter={filter} showKey={false} />
}

const runLabel = RunInfo.match({
  Running: () => "running",
  Exited: (run) => `exited ${run.exitCode}`,
  Stopped: () => "stopped"
})

const RunPicker = ({
  owner,
  service,
  version,
  current,
  onPick
}: {
  readonly owner: ReturnType<typeof ownerOfWorktree>
  readonly service: string
  readonly version: string
  readonly current: RunId | undefined
  readonly onPick: (runId: RunId) => void
}) => {
  const runs = resultLines(useAtomValue(runsAtom({ owner, service, version })))

  const [latest] = runs

  if (!latest) return null

  const pick = (value: string) => {
    const picked = runs.find((run) => String(run.id) === value)

    if (picked) onPick(picked.id)
  }

  return (
    <select value={current ?? latest.id} onChange={(event) => pick(event.target.value)}>
      {runs.map((run) => (
        <option key={run.id} value={run.id}>
          run #{run.n} · {runLabel(run)}
        </option>
      ))}
    </select>
  )
}

const EnvView = ({ id, service, version }: { readonly id: WorktreeId; readonly service: string; readonly version: string }) => {
  const vars = resultLines(useAtomValue(envAtom({ id, service: ServiceName.make(service), version })))

  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>Variable</th>
            <th>From</th>
            <th>Value</th>
          </tr>
        </thead>
        <tbody>
          {vars.map((entry) => (
            <tr key={entry.key}>
              <td>
                <code style={{ color: "var(--accent)" }}>{entry.key}</code>
              </td>
              <td className="dim">{entry.source}</td>
              <td>
                <code>{entry.value}</code>
                {entry.replaced ? <span className="faint"> (was {entry.replaced})</span> : null}
                {entry.warning ? <div className="c-Starting">{entry.warning}</div> : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const ProcessTable = ({ worktree, usage }: { readonly worktree: WorktreeView; readonly usage: UsageMap }) => (
  <div className="scroll">
    <table>
      <thead>
        <tr>
          <th>Name</th>
          <th>Kind</th>
          <th>State</th>
          <th>Run</th>
          <th>PID</th>
          <th>CPU</th>
          <th>Memory</th>
          <th>URL / reason</th>
        </tr>
      </thead>
      <tbody>
        {Object.entries(worktree.infra).map(([name, view]) => (
          <tr key={`infra-${name}`} className="clickable" onClick={() => go(`wt/${worktree.id}/infra:${name}`)}>
            <td>{name}</td>
            <td className="dim">infra</td>
            <td className={`c-${view._tag}`}>{infraLabel(view)}</td>
            <td className="dim" colSpan={4}>
              {view.scope}
            </td>
            <td>{infraLink(view)}</td>
          </tr>
        ))}
        {Object.entries(worktree.services).map(([name, view]) => {
          const run = runOf(view.state)
          const use = run ? usage[String(run.pid)] : undefined
          const url = serviceUrl(view)
          const shared = sharedLabel(view)

          return (
            <tr key={name} className="clickable" onClick={() => go(`wt/${worktree.id}/${name}`)}>
              <td className={shared ? "shared" : ""}>{name}</td>
              <td className="dim">{view._tag.toLowerCase()}</td>
              <td className={shared ? "shared" : `c-${view.state._tag}`}>{stateLabel(view.state)}</td>
              <td className="num dim">{run ? `#${run.run}` : ""}</td>
              <td className="num dim">{run?.pid ?? ""}</td>
              <td className={shared ? "num shared" : "num"}>{formatCpu(use)}</td>
              <td className={shared ? "num shared" : "num"}>{formatMem(use)}</td>
              <td>
                {shared ? <span className="shared">{shared} </span> : null}
                {url ? (
                  <a href={url} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()}>
                    {url.replace("http://", "")}
                  </a>
                ) : (
                  <span className="c-Failed">{stateDetail(view.state) ?? ""}</span>
                )}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  </div>
)

const DaemonOutput = ({ filter }: { readonly filter: string }) => {
  const lines = resultLines(useAtomValue(daemonLogAtom))

  return (
    <LogView lines={lines.map((line) => ({ key: "", text: `${line.level.padEnd(6)}${line.message}` }))} filter={filter} showKey={false} />
  )
}

const InfraRun = ({ name, instance, filter }: { readonly name: string; readonly instance: string; readonly filter: string }) => {
  const latest = resultLines(useAtomValue(runsAtom({ owner: ownerOfInfra(instance), service: name, version: instance })))[0]

  if (!latest) return <p className="empty">No process output for {name}.</p>

  return <RunOutput runId={latest.id} filter={filter} />
}

const InfraOutput = ({ name, view, filter }: { readonly name: string; readonly view: InfraView; readonly filter: string }) =>
  InfraView.match(view, {
    InfraStarting: () => <p className="empty">{name} is not running yet.</p>,
    InfraReady: (ready) => <InfraRun name={name} instance={ready.instance} filter={filter} />,
    InfraFailed: () => <p className="empty">{name} is not running yet.</p>
  })

const infraLink = (view: InfraView) => {
  const url = infraUrl(view)

  return url ? <a href={url}>{url.replace("http://", "")}</a> : null
}

type Group = "Views" | "Infra" | "Services" | "Daemon"

const groupOf = WorktreeEntry.$match({
  All: (): Group => "Views",
  Processes: (): Group => "Views",
  Daemon: (): Group => "Daemon",
  Infra: (): Group => "Infra",
  Service: (): Group => "Services"
})

const groups: ReadonlyArray<Group> = ["Views", "Infra", "Services", "Daemon"]

const EntryButton = ({
  worktree,
  entry,
  selected
}: {
  readonly worktree: WorktreeView
  readonly entry: WorktreeEntry
  readonly selected: string
}) => {
  const look = lookOf(entry)

  return (
    <button className={`entry ${entryKey(entry) === selected ? "on" : ""}`} onClick={() => go(`wt/${worktree.id}/${entryKey(entry)}`)}>
      <span className={`icon ${look.tone}`}>{look.icon}</span>
      <span className="label">{look.label}</span>
      <span className={`state ${serviceEntryOf(entry) ? look.tone : "faint"}`}>{look.state}</span>
    </button>
  )
}

const Sidebar = ({ worktree, selected }: { readonly worktree: WorktreeView; readonly selected: string }) => {
  const entries = entriesOf(worktree)

  const group = (title: Group) => (
    <Fragment key={title}>
      <div className="entry-group">{title}</div>
      {Array.filterMap(entries, (entry) =>
        groupOf(entry) === title
          ? Result.succeed(<EntryButton key={entryKey(entry)} worktree={worktree} entry={entry} selected={selected} />)
          : Result.failVoid
      )}
    </Fragment>
  )

  return <div className="panel sidebar">{groups.map(group)}</div>
}

const ServicePane = ({
  worktree,
  name,
  view,
  filter,
  showEnv
}: {
  readonly worktree: WorktreeView
  readonly name: string
  readonly view: ServiceView
  readonly filter: string
  readonly showEnv: boolean
}) => {
  const run = runOf(view.state)
  const [picked, setPicked] = useState<RunId | undefined>(undefined)
  const version = `${run?.run ?? 0}-${stateLabel(view.state)}`
  const runId = picked ?? run?.runId

  if (showEnv) return <EnvView id={worktree.id} service={name} version={version} />

  return (
    <>
      <div style={{ padding: "6px 12px", borderBottom: "1px solid var(--border)" }}>
        <RunPicker owner={ownerOfWorktree(worktree.id)} service={name} version={version} current={runId} onPick={setPicked} />
      </div>
      {runId ? <RunOutput runId={runId} filter={filter} /> : <p className="empty">{name} has not started yet.</p>}
    </>
  )
}

export const WorktreePage = ({
  worktree,
  ids,
  usage,
  selected,
  showEnv
}: {
  readonly worktree: WorktreeView
  readonly ids: ReadonlyArray<WorktreeId>
  readonly usage: UsageMap
  readonly selected: string
  readonly showEnv: boolean
}) => {
  const restart = useAtomSet(restartAtom)
  const [filter, setFilter] = useState("")
  const entries = entriesOf(worktree)
  const entry = entries.find((item) => entryKey(item) === selected) ?? WorktreeEntry.All()
  const look = lookOf(entry)
  const service = serviceEntryOf(entry)
  const url = service ? serviceUrl(service.view) : undefined
  const reason = service ? stateDetail(service.view.state) : undefined
  const at = ids.indexOf(worktree.id)
  useEffect(() => {
    document.title = `${worktree.branch} · ${worktree.project} · forkyard`
  }, [worktree.branch, worktree.project])
  const step = (by: number) => go(`wt/${ids[(at + by + ids.length) % ids.length]}/${entryKey(entry)}`)

  const content = () =>
    WorktreeEntry.$match(entry, {
      All: () => <AllOutput worktree={worktree} filter={filter} />,
      Processes: () => <ProcessTable worktree={worktree} usage={usage} />,
      Daemon: () => <DaemonOutput filter={filter} />,
      Infra: ({ name, view }) => <InfraOutput name={name} view={view} filter={filter} />,
      Service: ({ name, view }) => <ServicePane key={name} worktree={worktree} name={name} view={view} filter={filter} showEnv={showEnv} />
    })

  return (
    <div className="page">
      <div className="wt-header">
        <a href="#/">◀ Worktrees</a>
        <span className="stepper">
          <button className="button" title="Previous branch" disabled={ids.length < 2} onClick={() => step(-1)}>
            ◀
          </button>
          <button className="button" title="Next branch" disabled={ids.length < 2} onClick={() => step(1)}>
            ▶
          </button>
        </span>
        <span className="crumb">
          <span className="repo" style={{ borderColor: keyColor(worktree.project), color: keyColor(worktree.project) }}>
            {worktree.project}
          </span>
          <span className="sep">›</span>
          <span className="branch-name">{worktree.branch}</span>
          {worktree.profile === "default" ? null : <span className="c-Restarting">profile {worktree.profile}</span>}
        </span>
        <span className="dim">
          branch {at + 1} of {ids.length} in {worktree.project}
        </span>
        <code className="faint">{worktree.root}</code>
      </div>
      <div className="wt-body">
        <Sidebar worktree={worktree} selected={entryKey(entry)} />
        <div className="panel">
          <div className="pane-head">
            <span className={`title ${look.tone}`}>{look.icon}</span>
            <span className="title">{look.label}</span>
            {url ? (
              <a href={url} target="_blank" rel="noreferrer">
                {url.replace("http://", "")}
              </a>
            ) : null}
            {reason ? <span className="c-Failed">{reason}</span> : null}
            <div className="tools">
              {service ? (
                <>
                  <button className="button" onClick={() => restart({ id: worktree.id, service: ServiceName.make(service.name) })}>
                    ↻ Restart
                  </button>
                  <button className="button" onClick={() => go(`wt/${worktree.id}/${service.name}${showEnv ? "" : "/env"}`)}>
                    ≡ {showEnv ? "Logs" : "Env"}
                  </button>
                  <button className="button" disabled={!url} onClick={() => url && window.open(url, "_blank")}>
                    ↗ Open
                  </button>
                </>
              ) : null}
              <input className="filter" placeholder="Filter output" value={filter} onChange={(event) => setFilter(event.target.value)} />
            </div>
          </div>
          {content()}
        </div>
      </div>
    </div>
  )
}
