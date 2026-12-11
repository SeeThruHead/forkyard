import { PgClient } from "@effect/sql-pg"
import { Data, type Duration, Effect, Option, Redacted, Schedule, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { branchSlug, databaseName, InfraName, type Port, templateDatabaseName, worktreeId } from "../Ids.ts"
import {
  cmd,
  type Env,
  InfraError,
  type InfraServer,
  type InfraSpec,
  type InfraTools,
  type Run,
  type StartRequest,
  type TenantRequest,
  toRun,
  type Worktree
} from "../Stack.ts"
import { containerName, dockerContainer, dockerReach, port, publish, readyOrExit } from "./Shared.ts"

export type Database = {
  readonly url: string
  readonly database: string
  readonly host: string
  readonly port: Port
}

export type Golden = { readonly migrate: string | Run } | { readonly snapshot: { readonly worktree: string } }

export type Copy = "clone" | "full"

type Options = {
  readonly name?: string
  readonly image?: string
  readonly scope: "shared" | "worktree"
  readonly database?: (worktree: Worktree) => string
  readonly golden?: Golden
  readonly copy?: Copy
  readonly env?: (database: Database) => Env
  readonly reapAfter?: Duration.Input | false
}

const cloningFilesystems = ["btrfs", "xfs", "zfs", "apfs"]

const urlFor = (port: Port, database: string) => `postgres://postgres@${dockerReach}:${port}/${database}`

const majorVersion = (image: string) => Number(/postgres:(\d+)/.exec(image)?.[1] ?? "0")

const dataPath = (image: string) => {
  const major = majorVersion(image)

  if (major > 0 && major < 18) return "/var/lib/postgresql/data"

  return "/var/lib/postgresql"
}

const variantOf = (image: string) => image.toLowerCase().replace(/[^a-z0-9]+/g, "-")

type GoldenBuild = {
  readonly serverPort: Port
  readonly plan: GoldenPlan
  readonly worktree: Worktree
  readonly tools: InfraTools
}

type NewDatabase = { readonly database: string; readonly template: string | undefined }

const onDatabase =
  ({ port, database }: { readonly port: Port; readonly database: string }) =>
  <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    effect.pipe(Effect.provide(PgClient.layer({ url: Redacted.make(urlFor(port, database)) })))

const exists = Effect.fnUntraced(function* (database: string) {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql<{ readonly n: number }>`SELECT count(*)::int AS n FROM pg_database WHERE datname = ${database}`

  return (rows[0]?.n ?? 0) > 0
})

const sealed = Effect.fnUntraced(function* (database: string) {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql<{ readonly n: number }>`SELECT count(*)::int AS n FROM pg_database WHERE datname = ${database} AND datistemplate`

  return (rows[0]?.n ?? 0) > 0
})

const closeTo = (database: string) => SqlClient.SqlClient.use((sql) => sql`ALTER DATABASE ${sql(database)} WITH ALLOW_CONNECTIONS false`)

const endSessions = (database: string) =>
  SqlClient.SqlClient.use(
    (sql) => sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${database} AND pid <> pg_backend_pid()`
  )

const openTo = (database: string) => SqlClient.SqlClient.use((sql) => sql`ALTER DATABASE ${sql(database)} WITH ALLOW_CONNECTIONS true`)

const createFrom = (database: string, template: string) =>
  SqlClient.SqlClient.use((sql) => sql`CREATE DATABASE ${sql(database)} TEMPLATE ${sql(template)} STRATEGY FILE_COPY`)

const seal = (database: string) =>
  SqlClient.SqlClient.use((sql) => sql`ALTER DATABASE ${sql(database)} WITH ALLOW_CONNECTIONS false IS_TEMPLATE true`)

const dropTemplate = (database: string) =>
  SqlClient.SqlClient.use((sql) =>
    sql`ALTER DATABASE ${sql(database)} WITH IS_TEMPLATE false`.pipe(Effect.andThen(sql`DROP DATABASE IF EXISTS ${sql(database)}`))
  )

const dropDatabase = (database: string) => SqlClient.SqlClient.use((sql) => sql`DROP DATABASE IF EXISTS ${sql(database)} WITH (FORCE)`)

const dropIfUnused = (database: string) => SqlClient.SqlClient.use((sql) => sql`DROP DATABASE IF EXISTS ${sql(database)}`)

const connectionsTo = (database: string) =>
  SqlClient.SqlClient.use(
    (sql) => sql<{ readonly n: number }>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${database}`
  ).pipe(Effect.map((rows) => rows[0]?.n ?? 0))

const untilNoSessions = (database: string) =>
  connectionsTo(database).pipe(
    Effect.flatMap((sessions) => (sessions === 0 ? Effect.void : Effect.fail(`${database} still has ${sessions} sessions`))),
    Effect.retry(Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "10 seconds" })))
  )

type GoldenPlan = Data.TaggedEnum<{ Migrate: { readonly run: Run }; Snapshot: { readonly worktree: string } }>

const GoldenPlan = Data.taggedEnum<GoldenPlan>()

const isSnapshotGolden = Schema.is(Schema.Struct({ snapshot: Schema.Struct({ worktree: Schema.String }) }))

const goldenPlanOf = (golden: Golden): GoldenPlan =>
  isSnapshotGolden(golden)
    ? GoldenPlan.Snapshot({ worktree: golden.snapshot.worktree })
    : GoldenPlan.Migrate({ run: toRun(golden.migrate) })

export const docker = (options: Options): InfraSpec => {
  const golden = options.golden === undefined ? undefined : goldenPlanOf(options.golden)
  const name = InfraName.make(options.name ?? "postgres")
  const image = options.image ?? "postgres:18"
  const canClone = majorVersion(image) >= 18
  const copy: Copy = options.copy ?? (canClone ? "clone" : "full")
  const fail = (message: string) => new InfraError({ infra: name, message })

  const step =
    (label: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError((error) => fail(`${label}: ${String(error)}`)))

  const onServer =
    (serverPort: Port, label: string) =>
    <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      onDatabase({ port: serverPort, database: "postgres" })(effect).pipe(step(label))

  const databaseOf = (worktree: Worktree) => options.database?.(worktree) ?? databaseName(worktree.project, worktree.branch)
  const goldenOf = (worktree: Worktree) => templateDatabaseName(worktree.project)

  const worktreeOnBranch = (worktree: Worktree, branch: string): Worktree =>
    Option.match(branchSlug(branch), {
      onNone: () => worktree,
      onSome: (slug) => ({ ...worktree, id: worktreeId(slug, worktree.project), branch: slug })
    })

  const snapshotSourceOf = (worktree: Worktree, branch: string) => databaseOf(worktreeOnBranch(worktree, branch))

  const isSnapshotSource = (worktree: Worktree, plan: GoldenPlan | undefined) => {
    if (plan === undefined) return false

    return GoldenPlan.$match(plan, {
      Migrate: () => false,
      Snapshot: ({ worktree: branch }) => snapshotSourceOf(worktree, branch) === databaseOf(worktree)
    })
  }

  const howBuilt = (plan: GoldenPlan, worktree: Worktree) =>
    GoldenPlan.$match(plan, {
      Migrate: () => `by migrating, from ${worktree.id}`,
      Snapshot: ({ worktree: branch }) => `as a snapshot of ${snapshotSourceOf(worktree, branch)}`
    })

  const migrateGolden = Effect.fn("Postgres.migrateGolden")(function* ({ serverPort, worktree, tools }: GoldenBuild, migrate: Run) {
    const golden = goldenOf(worktree)

    yield* onServer(serverPort, "create golden")(SqlClient.SqlClient.use((sql) => sql`CREATE DATABASE ${sql(golden)}`))
    yield* tools
      .exec({ name: "golden migrate", run: migrate, env: { DATABASE_URL: urlFor(serverPort, golden) }, cwd: worktree.root })
      .pipe(Effect.scoped)
  })

  const snapshotGolden = Effect.fn("Postgres.snapshotGolden")(function* (
    serverPort: Port,
    { golden, source }: { readonly golden: string; readonly source: string }
  ) {
    yield* Effect.annotateCurrentSpan({ "forkyard.db.source": source })

    if (!(yield* onServer(serverPort, "check snapshot source")(exists(source))))
      return yield* fail(`the golden is a snapshot of ${source}, which does not exist yet. Start that worktree first.`)

    yield* Effect.acquireUseRelease(
      onServer(serverPort, `close ${source} for a moment`)(closeTo(source)),
      () =>
        onServer(
          serverPort,
          `end sessions on ${source}`
        )(endSessions(source)).pipe(
          Effect.andThen(onServer(serverPort, `wait for sessions on ${source} to end`)(untilNoSessions(source))),
          Effect.andThen(onServer(serverPort, "snapshot golden")(createFrom(golden, source)))
        ),
      () => onServer(serverPort, `reopen ${source}`)(openTo(source)).pipe(Effect.orDie)
    )
  })

  const buildGolden = Effect.fn("Postgres.buildGolden")(
    function* (build: GoldenBuild) {
      const { serverPort, plan, worktree } = build
      const template = goldenOf(worktree)
      yield* GoldenPlan.$match(plan, {
        Migrate: ({ run }) => migrateGolden(build, run),
        Snapshot: ({ worktree: branch }) => snapshotGolden(serverPort, { golden: template, source: snapshotSourceOf(worktree, branch) })
      })
      yield* onServer(serverPort, "seal golden")(seal(template))
    },
    (effect, { serverPort, plan, worktree }) =>
      effect.pipe(
        Effect.onError(() => onServer(serverPort, "drop unfinished golden")(dropDatabase(goldenOf(worktree))).pipe(Effect.ignore)),
        Effect.tap(() => Effect.logInfo(`[${name}] built golden ${goldenOf(worktree)} ${howBuilt(plan, worktree)}`))
      )
  )

  const ensureGolden = Effect.fn("Postgres.ensureGolden")(function* (build: GoldenBuild) {
    const { serverPort, worktree } = build
    yield* Effect.annotateCurrentSpan({ "db.namespace": goldenOf(worktree), "forkyard.worktree": worktree.id })

    if (yield* onServer(serverPort, "check golden")(sealed(goldenOf(worktree)))) return
    yield* onServer(serverPort, "drop unfinished golden")(dropDatabase(goldenOf(worktree)))
    yield* buildGolden(build)
  })

  const templateFor = (worktree: Worktree) => {
    if (!golden) return undefined

    if (isSnapshotSource(worktree, golden)) return undefined

    return goldenOf(worktree)
  }

  const createDatabase = Effect.fn("Postgres.createDatabase")(function* (serverPort: Port, { database, template }: NewDatabase) {
    yield* Effect.annotateCurrentSpan({ "db.namespace": database, "forkyard.db.template": template ?? "", "forkyard.db.copy": copy })
    yield* onServer(
      serverPort,
      "create database"
    )(template ? createFrom(database, template) : SqlClient.SqlClient.use((sql) => sql`CREATE DATABASE ${sql(database)}`))
  })

  const ensureDatabase = Effect.fnUntraced(function* (serverPort: Port, wanted: NewDatabase) {
    if (yield* onServer(serverPort, "check database")(exists(wanted.database))) return false
    yield* createDatabase(serverPort, wanted)

    return true
  })

  const warnIfClonesCopy = Effect.fn("Postgres.checkClone")(function* (container: string, tools: InfraTools) {
    const filesystem = yield* tools
      .exec({
        name: "volume filesystem",
        run: cmd("docker", "exec", container, "stat", "-f", "-c", "%T", "/var/lib/postgresql"),
        env: {},
        cwd: "/"
      })
      .pipe(
        Effect.scoped,
        Effect.map((output) => output.trim()),
        Effect.orElseSucceed(() => "unknown")
      )

    yield* Effect.annotateCurrentSpan({ "forkyard.db.volume_filesystem": filesystem })

    if (cloningFilesystems.includes(filesystem)) return
    yield* Effect.logWarning(
      `[${name}] copy is "clone" but the data volume is on ${filesystem}, which cannot share blocks: every worktree database will be a full copy`
    )
  })

  const start = Effect.fn("Postgres.start")(function* ({ instance, tools }: StartRequest) {
    if (copy === "clone" && !canClone) return yield* fail(`copy "clone" needs Postgres 18 or newer, and the image is ${image}`)

    const container = containerName(name, instance)
    const hostPort = yield* port(name)
    const cloneFlags = copy === "clone" ? ["-c", "file_copy_method=clone"] : []
    yield* Effect.annotateCurrentSpan({
      "db.system.name": "postgresql",
      "container.image.name": image,
      "server.port": hostPort,
      "forkyard.db.copy": copy
    })

    const started = yield* dockerContainer(tools, {
      infra: name,
      name: container,
      args: [
        "-p",
        publish(hostPort, 5432),
        "-e",
        "POSTGRES_HOST_AUTH_METHOD=trust",
        "-v",
        `${container}-data:${dataPath(image)}`,
        "--stop-signal",
        "SIGINT",
        image,
        ...cloneFlags
      ]
    })

    yield* readyOrExit(started, {
      infra: name,
      check: onDatabase({ port: hostPort, database: "postgres" })(SqlClient.SqlClient.use((sql) => sql`SELECT 1`)),
      within: "60 seconds"
    })

    if (copy === "clone") yield* warnIfClonesCopy(container, tools)

    return { port: hostPort, env: {}, routes: {} }
  })

  const serverPortOf = (server: InfraServer) => (server.port ? Effect.succeed(server.port) : Effect.fail(fail("server has no port")))

  const tenant = Effect.fn("Postgres.tenant")(function* ({ server, worktree, tools }: TenantRequest) {
    const serverPort = yield* serverPortOf(server)
    const database = databaseOf(worktree)
    const template = templateFor(worktree)
    yield* Effect.annotateCurrentSpan({ "db.system.name": "postgresql", "db.namespace": database, "forkyard.worktree": worktree.id })

    if (template && golden) yield* server.exclusive(ensureGolden({ serverPort, plan: golden, worktree, tools }))

    const created = yield* server.exclusive(ensureDatabase(serverPort, { database, template }))
    yield* Effect.annotateCurrentSpan({ "forkyard.db.created": created })

    const url = urlFor(serverPort, database)

    return options.env?.({ url, database, host: dockerReach, port: serverPort }) ?? { DATABASE_URL: url }
  })

  const refreshGolden = Effect.fn("Postgres.refreshGolden")(function* ({ server, worktree, tools }: TenantRequest) {
    if (!golden) return yield* fail("this Postgres has no golden configured")
    const serverPort = yield* serverPortOf(server)
    yield* server.exclusive(
      onServer(
        serverPort,
        "drop old golden"
      )(dropTemplate(goldenOf(worktree))).pipe(Effect.andThen(buildGolden({ serverPort, plan: golden, worktree, tools })))
    )

    return `rebuilt ${goldenOf(worktree)}; new worktrees and reset databases start from it`
  })

  const resetDatabase = Effect.fn("Postgres.resetDatabase")(function* ({ server, worktree, tools }: TenantRequest) {
    const serverPort = yield* serverPortOf(server)
    const database = databaseOf(worktree)
    const template = templateFor(worktree)

    if (isSnapshotSource(worktree, golden)) return yield* fail(`${database} is the snapshot source; it is never reset`)

    if (template && golden) yield* server.exclusive(ensureGolden({ serverPort, plan: golden, worktree, tools }))
    yield* server.exclusive(
      onServer(serverPort, "drop database")(dropDatabase(database)).pipe(Effect.andThen(createDatabase(serverPort, { database, template })))
    )

    return `recreated ${database}${template ? ` from ${template}` : ""}; restart services that keep connections open`
  })

  const forget = Effect.fn("Postgres.forget")(function* ({ server, worktree: tenant }: TenantRequest) {
    if (isSnapshotSource(tenant, golden)) return false
    const serverPort = yield* serverPortOf(server)
    const database = databaseOf(tenant)

    if ((yield* onServer(serverPort, "count connections")(connectionsTo(database))) > 0) return false

    return yield* onServer(
      serverPort,
      "drop unused database"
    )(dropIfUnused(database)).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false))
    )
  })

  return {
    name,
    scope: options.scope,
    variant: variantOf(image),
    start,
    tenant,
    ...(options.reapAfter === false ? {} : { reap: { after: options.reapAfter ?? "7 days", forget } }),
    actions: { "refresh-golden": refreshGolden, "reset-database": resetDatabase }
  }
}
