import { Effect, Layer, Schema } from "effect"
import { Migrator, SqlClient, type SqlError } from "effect/sql"
import { runtimeName } from "./platform/Runtime.ts"

const migrations = Migrator.fromRecord({
  "1_processes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE processes (pid INTEGER PRIMARY KEY, worktree TEXT NOT NULL, service TEXT NOT NULL)`
  }),
  "2_worktrees": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE worktrees (slug TEXT PRIMARY KEY, root TEXT NOT NULL, desired TEXT NOT NULL)`
  }),
  "3_runs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      worktree TEXT NOT NULL,
      service TEXT NOT NULL,
      n INTEGER NOT NULL,
      pid INTEGER NOT NULL,
      command TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      exit_code INTEGER
    )`
    yield* sql`CREATE INDEX runs_by_service ON runs (worktree, service, n)`
    yield* sql`CREATE TABLE log_lines (
      run_id INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      at INTEGER NOT NULL,
      line TEXT NOT NULL,
      PRIMARY KEY (run_id, seq)
    )`
  }),
  "4_worktree_branch": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE worktrees ADD COLUMN branch TEXT NOT NULL DEFAULT ''`
    yield* sql`ALTER TABLE worktrees ADD COLUMN stack_file TEXT NOT NULL DEFAULT ''`
  }),
  "5_process_identity": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE processes ADD COLUMN daemon_id TEXT NOT NULL DEFAULT ''`
    yield* sql`ALTER TABLE processes ADD COLUMN boot_minute INTEGER NOT NULL DEFAULT 0`
  }),
  "6_worktrees_by_folder": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE worktrees_by_folder (
      root TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      desired TEXT NOT NULL,
      branch TEXT NOT NULL DEFAULT '',
      stack_file TEXT NOT NULL DEFAULT ''
    )`
    yield* sql`INSERT OR IGNORE INTO worktrees_by_folder (root, slug, desired, branch, stack_file)
      SELECT root, slug, desired, branch, stack_file FROM worktrees ORDER BY rowid`
    yield* sql`DROP TABLE worktrees`
    yield* sql`ALTER TABLE worktrees_by_folder RENAME TO worktrees`
  }),
  "7_worktree_profile": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE worktrees ADD COLUMN profile TEXT NOT NULL DEFAULT 'default'`
  }),
  "8_process_start_time": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE processes ADD COLUMN started_at INTEGER`
  }),
  "9_infra_tenants": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE infra_tenants (
      infra TEXT NOT NULL,
      instance TEXT NOT NULL,
      tenant TEXT NOT NULL,
      worktree TEXT NOT NULL,
      root TEXT NOT NULL,
      last_used INTEGER NOT NULL,
      PRIMARY KEY (infra, instance, tenant, root)
    )`
  }),
  "10_pins": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE pins (worktree TEXT NOT NULL, service TEXT NOT NULL, PRIMARY KEY (worktree, service))`
  }),
  "11_pin_kinds": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE pins_by_kind (worktree TEXT NOT NULL, service TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (worktree, service, kind))`
    yield* sql`INSERT INTO pins_by_kind (worktree, service, kind) SELECT worktree, service, 'own' FROM pins`
    yield* sql`DROP TABLE pins`
    yield* sql`ALTER TABLE pins_by_kind RENAME TO pins`
  })
})

const sqliteClient = (filename: string): Promise<Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>> =>
  runtimeName === "bun"
    ? import("@effect/sql-sqlite-bun").then(({ SqliteClient }) => SqliteClient.layer({ filename }))
    : import("@effect/sql-sqlite-node").then(({ SqliteClient }) => SqliteClient.layer({ filename }))

export class DriverUnavailable extends Schema.TaggedError<DriverUnavailable>()("DriverUnavailable", {
  message: Schema.String
}) {}

const loadDriver = (filename: string) =>
  Effect.tryPromise({
    try: () => sqliteClient(filename),
    catch: (cause) => new DriverUnavailable({ message: `the ${runtimeName} SQLite driver could not be loaded: ${String(cause)}` })
  })

const migrate = Migrator.make({})

export const layer = (filename: string) =>
  Layer.effectDiscard(migrate({ loader: migrations })).pipe(Layer.provideMerge(Layer.unwrap(loadDriver(filename))))
