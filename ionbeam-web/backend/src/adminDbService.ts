import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import { config, type Config } from "./config";
import { expandPlaceholders } from "./secretStore";

export interface PgConnection {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string | null;
  sslMode?: string | null;
  commandTimeoutMs: number;
}

const ADMIN_DB_SYNC_STATUS_PATH = process.env.IOBEAM_ADMIN_DB_SYNC_STATUS_PATH?.trim() ||
  path.join(os.homedir(), ".local", "state", "ionbeam-web", "admin-db-sync.json");

export function getAdminDatabaseLastSyncAt(): string | null {
  try {
    const value = JSON.parse(fs.readFileSync(ADMIN_DB_SYNC_STATUS_PATH, "utf8")) as { last_sync_at?: unknown };
    if (typeof value.last_sync_at !== "string" || !Number.isFinite(Date.parse(value.last_sync_at))) return null;
    return new Date(value.last_sync_at).toISOString();
  } catch {
    return null;
  }
}

function recordAdminDatabaseLastSyncAt(timestamp: string): void {
  const directory = path.dirname(ADMIN_DB_SYNC_STATUS_PATH);
  fs.mkdirSync(directory, { recursive: true, mode: 0o2770 });
  const temporary = `${ADMIN_DB_SYNC_STATUS_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ last_sync_at: timestamp })}\n`, { mode: 0o660 });
  fs.chmodSync(temporary, 0o660);
  fs.renameSync(temporary, ADMIN_DB_SYNC_STATUS_PATH);
}

export interface AdminDatabaseSetupOptions {
  connection: PgConnection;
  adminDatabase?: string;
  schemaFile?: string;
  seedFile?: string;
  loadSeed?: boolean;
  ensureDatabase?: boolean;
  ensureRole?: boolean;
  roleName?: string;
}

export interface AdminDatabaseSetupResult {
  ok: true;
  connection: Omit<PgConnection, "password"> & { password: boolean };
  steps: Array<{ name: string; ok: boolean; detail: string }>;
}

const ADMIN_DB_BACKOFF_MS = 15_000;
const adminDbBackoffByKey = new Map<string, number>();

export function pgConnectionFromRuntimeConfig(source: Config = config): PgConnection {
  return {
    host: source.adminDbHost,
    port: source.adminDbPort,
    database: source.adminDbName,
    user: source.adminDbUser,
    password: source.adminDbPassword,
    sslMode: source.adminDbSslMode,
    commandTimeoutMs: source.adminDbCommandTimeoutMs,
  };
}

export function pgConnectionFromOperationRuntimeConfig(source: Config = config): PgConnection {
  return {
    host: source.operationDbHost,
    port: source.operationDbPort,
    database: source.operationDbName,
    user: source.operationDbUser,
    password: source.operationDbPassword,
    sslMode: source.operationDbSslMode,
    commandTimeoutMs: source.operationDbCommandTimeoutMs,
  };
}

export function pgConnectionFromAdminConfig(data: unknown, fallback: PgConnection = pgConnectionFromRuntimeConfig()): PgConnection {
  // IobeamAdmin.json holds ${VAR} placeholders; resolve them from the secrets file.
  const db = expandPlaceholders(readRecord(data, ["Database"]));
  // No shared admin server configured (no host and no login resolved, e.g. a
  // fresh host whose installer had no credentials): use the local admin
  // database the deployment created, as a whole, rather than mixing the local
  // login with the shared server's database name.
  if (!stringValue(db.Host ?? db.host) && !stringValue(db.User ?? db.user ?? db.Username ?? db.username)
      && !stringValue(db.ConnectionString ?? db.connectionString)) {
    return { ...fallback };
  }
  const connectionString = stringValue(db.ConnectionString ?? db.connectionString);
  const parsed = connectionString ? parsePostgresConnectionString(connectionString) : null;
  return {
    host: stringValue(db.Host ?? db.host) || parsed?.host || fallback.host,
    port: numberValue(db.Port ?? db.port) || parsed?.port || fallback.port,
    database:
      stringValue(db.DatabaseName ?? db.databaseName ?? db.Database ?? db.database) ||
      parsed?.database ||
      fallback.database,
    user: stringValue(db.User ?? db.user ?? db.Username ?? db.username) || parsed?.user || fallback.user,
    password:
      stringValue(db.Password ?? db.password) ||
      parsed?.password ||
      fallback.password,
    sslMode: stringValue(db.SslMode ?? db.sslMode) || parsed?.sslMode || fallback.sslMode || null,
    commandTimeoutMs:
      numberValue(db.CommandTimeoutMs ?? db.commandTimeoutMs) ||
      parsed?.commandTimeoutMs ||
      fallback.commandTimeoutMs,
  };
}

export function pgConnectionFromAdminConfigMode(data: unknown, fallback: PgConnection = pgConnectionFromRuntimeConfig()): PgConnection {
  const db = readRecord(data, ["Database"]);
  const mode = stringValue(db.ConnectionMode ?? db.connectionMode).toLowerCase();
  return mode === "local" ? { ...fallback } : pgConnectionFromAdminConfig(data, fallback);
}

/** Refresh the provisioned local admin database from the configured remote database. */
export async function syncAdminDatabaseToLocal(remote: PgConnection, local: PgConnection = pgConnectionFromRuntimeConfig()): Promise<void> {
  if (connectionKey(remote) === connectionKey(local)) {
    throw new Error("Remote and local database connections point to the same database");
  }

  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "iobeam-admin-sync-"));
  fs.chmodSync(tempDirectory, 0o700);
  const dumpPath = path.join(tempDirectory, "remote.dump");
  const fd = fs.openSync(dumpPath, "wx", 0o600);
  fs.closeSync(fd);
  try {
    await runPostgresTool("pg_dump", [
      "--no-password", "--format=custom", "--no-owner", "--no-acl", "--file", dumpPath,
      "-h", remote.host, "-p", String(remote.port), "-U", remote.user, "-d", remote.database,
    ], remote);
    // The local schema may have objects created after the remote snapshot,
    // including functions that depend on the schema itself. pg_restore's
    // generated DROP SCHEMA lacks CASCADE, so remove that schema explicitly
    // before restoring the snapshot.
    await runPsql(["-v", "ON_ERROR_STOP=1"], local.database,
      "DROP SCHEMA IF EXISTS iobeam_admin CASCADE;", local);
    await runPostgresTool("pg_restore", [
      "--no-password", "--single-transaction", "--exit-on-error", "--clean", "--if-exists",
      // Restore as the configured local connection user. That user owns the
      // provisioned local objects; forcing iobeam_admin_owner here makes
      // --clean fail when it tries to alter objects owned by the local user.
      "--no-owner", "--no-acl",
      "-h", local.host, "-p", String(local.port), "-U", local.user, "--dbname", local.database, dumpPath,
    ], local);
    recordAdminDatabaseLastSyncAt(new Date().toISOString());
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

export function pgConnectionFromOperationConfig(
  data: unknown,
  fallback: PgConnection = pgConnectionFromOperationRuntimeConfig(),
): PgConnection {
  const nested = expandPlaceholders(readRecord(data, ["Database"]));
  const root = data && typeof data === "object" && !Array.isArray(data)
    ? expandPlaceholders(data as Record<string, unknown>)
    : {};
  const db = Object.keys(nested).length > 0 ? nested : root;
  const connectionString = stringValue(db.ConnectionString ?? db.connectionString);
  const parsed = connectionString ? parsePostgresConnectionString(connectionString) : null;
  return {
    host: stringValue(db.Host ?? db.host) || parsed?.host || fallback.host,
    port: numberValue(db.Port ?? db.port) || parsed?.port || fallback.port,
    database:
      stringValue(db.DatabaseName ?? db.databaseName ?? db.Database ?? db.database) ||
      parsed?.database ||
      "operation_data",
    user: stringValue(db.User ?? db.user ?? db.Username ?? db.username) || parsed?.user || fallback.user,
    password:
      stringValue(db.Password ?? db.password) ||
      parsed?.password ||
      fallback.password,
    sslMode: stringValue(db.SslMode ?? db.sslMode) || parsed?.sslMode || fallback.sslMode || null,
    commandTimeoutMs:
      numberValue(db.CommandTimeoutMs ?? db.commandTimeoutMs) ||
      parsed?.commandTimeoutMs ||
      fallback.commandTimeoutMs,
  };
}

/**
 * Idempotent SQL that is loaded after 001_schema.sql (and the optional seed) on every admin database setup.
 * 003 adds the FIB / SEM calibration-parameter tables and stored functions (see calibrationRepository.ts).
 * 005 adds the single-row-per-equipment Dimension Cal setting (see dimensionCalibrationRepository.ts).
 * 006 adds the equipment CSV export and validated, atomic import functions.
 * The 2 MB parameter catalog itself is 004_calibration_seed.sql, loaded by `npm run db:seed:calibration`
 * or automatically the first time the calibration API is used (ensureCalibrationCatalog).
 */
export const ADMIN_EXTRA_SCHEMA_FILES = [
  "003_calibration_schema.sql",
  "005_dimension_calibration_schema.sql",
  "006_equipment_csv_functions.sql",
  "007_pattern_recipes.sql",
  "008_pattern_recipe_editing.sql",
  "009_pattern_recipe_history.sql",
  "010_restore_technology_nodes.sql",
  "011_processing_catalogue.sql",
  "012_custom_patterns.sql",
  "013_pattern_gray_profiles.sql",
  "014_technology_node_45nm.sql",
  "015_profile_region_text.sql",
  "016_profile_technology_node.sql",
  "019_pattern_dwell_defaults.sql",
  "020_remove_profile_transition_settings.sql",
  "021_profile_runtime_snapshots.sql",
  "022_restore_legacy_profile_data.sql",
  "023_layer_type.sql",
  "024_smh_calibration.sql",
  "025_layer_via.sql",
  "026_tech_node_calibration.sql",
  "027_profile_frames.sql",
  "028_profile_diagnostics.sql",
];

export async function applyAdminDatabaseSetup(options: AdminDatabaseSetupOptions): Promise<AdminDatabaseSetupResult> {
  return applyDatabaseSetup(options, ["public", "iobeam_admin", "ionbeam_asset"], ADMIN_EXTRA_SCHEMA_FILES);
}

export async function applyOperationDatabaseSetup(options: AdminDatabaseSetupOptions): Promise<AdminDatabaseSetupResult> {
  return applyDatabaseSetup(options, ["operation_data"]);
}

async function applyDatabaseSetup(
  options: AdminDatabaseSetupOptions,
  grantSchemas: string[],
  extraSchemaFiles: string[] = [],
): Promise<AdminDatabaseSetupResult> {
  const connection = options.connection;
  const steps: AdminDatabaseSetupResult["steps"] = [];
  const adminDatabase = options.adminDatabase || "postgres";
  const schemaFile = resolveSqlFile(options.schemaFile || "001_schema.sql");
  const seedFile = resolveSqlFile(options.seedFile || "002_seed_root_user.sql");

  if (options.ensureDatabase !== false) {
    const created = await ensureDatabase(connection, adminDatabase);
    steps.push(created);
  }

  const sqlFiles = [readSql(schemaFile)];
  if (options.loadSeed !== false) {
    sqlFiles.push(readSql(seedFile));
  }
  // After the seed on purpose: extra files change search_path, and 002 relies on the one 001 set.
  for (const extra of extraSchemaFiles) {
    sqlFiles.push(readSql(resolveSqlFile(extra)));
  }
  await runPsql(["-v", "ON_ERROR_STOP=1"], connection.database, sqlFiles.join("\n"), connection);
  steps.push({
    name: "load-schema",
    ok: true,
    detail: `loaded ${[path.basename(schemaFile), ...(options.loadSeed === false ? [] : [path.basename(seedFile)]), ...extraSchemaFiles].join(", ")}`,
  });

  if (options.ensureRole !== false) {
    const roleName = (options.roleName || connection.user).trim();
    if (roleName) {
      await runPsql(
        ["-v", "ON_ERROR_STOP=1"],
        connection.database,
        roleGrantSql(connection.database, roleName, grantSchemas),
        connection,
      );
      steps.push({ name: "ensure-role", ok: true, detail: `ensured role and grants for ${roleName}` });
    }
  }

  return {
    ok: true,
    connection: {
      host: connection.host,
      port: connection.port,
      database: connection.database,
      user: connection.user,
      password: Boolean(connection.password),
      sslMode: connection.sslMode,
      commandTimeoutMs: connection.commandTimeoutMs,
    },
    steps,
  };
}

export function runPsql(
  args: string[],
  database = config.adminDbName,
  stdin?: string,
  connection: PgConnection = pgConnectionFromRuntimeConfig(),
): Promise<string> {
  const target = { ...connection, database };
  const backoffKey = connectionKey(target);
  return new Promise((resolve, reject) => {
    const backoffUntil = adminDbBackoffByKey.get(backoffKey) ?? 0;
    if (Date.now() < backoffUntil) {
      reject(
        new Error(
          `psql temporarily unavailable for ${target.host}:${target.port}/${target.database} after a recent connection failure`,
        ),
      );
      return;
    }

    let settled = false;
    const child = spawn(
      "psql",
      [
        "-h",
        target.host,
        "-p",
        String(target.port),
        "-U",
        target.user,
        "-d",
        target.database,
        ...args,
      ],
      {
        env: {
          ...process.env,
          ...(target.password ? { PGPASSWORD: target.password } : {}),
          ...(target.sslMode ? { PGSSLMODE: target.sslMode } : {}),
          PGCONNECT_TIMEOUT: String(Math.max(1, Math.ceil(target.commandTimeoutMs / 1000))),
        },
        stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      },
    );
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      adminDbBackoffByKey.set(backoffKey, Date.now() + ADMIN_DB_BACKOFF_MS);
      reject(
        new Error(
          `psql timed out after ${target.commandTimeoutMs}ms connecting to ${target.host}:${target.port}/${target.database}`,
        ),
      );
    }, target.commandTimeoutMs);

    function finish(fn: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      fn();
    }

    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    if (stdin !== undefined) {
      child.stdin?.on("error", (err: NodeJS.ErrnoException) => {
        // psql may exit before consuming SQL (for example on a connection
        // failure). Its close handler reports stderr and the exit status.
        if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") return;
        finish(() => reject(err));
      });
      child.stdin?.setDefaultEncoding("utf8");
      child.stdin?.end(stdin);
    }
    child.on("error", (err) => {
      finish(() => {
        if (isDbConnectivityError(err.message)) {
          adminDbBackoffByKey.set(backoffKey, Date.now() + ADMIN_DB_BACKOFF_MS);
        }
        reject(err);
      });
    });
    child.on("close", (code) => {
      finish(() => {
        if (code === 0) {
          adminDbBackoffByKey.set(backoffKey, 0);
          resolve(stdout);
          return;
        }
        const message = stderr.trim() || `psql exited with code ${code}`;
        if (isDbConnectivityError(message)) {
          adminDbBackoffByKey.set(backoffKey, Date.now() + ADMIN_DB_BACKOFF_MS);
        }
        reject(new Error(message));
      });
    });
  });
}

function runPostgresTool(program: "pg_dump" | "pg_restore", args: string[], connection: PgConnection): Promise<void> {
  const timeoutMs = 30 * 60 * 1000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let stderr = "";
    const child = spawn(program, args, {
      env: {
        ...process.env,
        ...(connection.password ? { PGPASSWORD: connection.password } : {}),
        ...(connection.sslMode ? { PGSSLMODE: connection.sslMode } : {}),
        PGCONNECT_TIMEOUT: String(Math.max(1, Math.ceil(connection.commandTimeoutMs / 1000))),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new Error(`${program} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      fn();
    };
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code) => finish(() => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `${program} exited with code ${code}`));
    }));
  });
}

async function ensureDatabase(connection: PgConnection, adminDatabase: string): Promise<{ name: string; ok: boolean; detail: string }> {
  const existsSql = `SELECT 1 FROM pg_database WHERE datname = ${sqlLiteral(connection.database)}`;
  const out = await runPsql(["-Atqc", existsSql], adminDatabase, undefined, connection);
  if (out.trim() === "1") {
    return { name: "ensure-database", ok: true, detail: `${connection.database} already exists` };
  }

  await runPsql(["-v", "ON_ERROR_STOP=1"], adminDatabase, `CREATE DATABASE ${quoteIdent(connection.database)};`, connection);
  return { name: "ensure-database", ok: true, detail: `created ${connection.database}` };
}

function parsePostgresConnectionString(value: string): Partial<PgConnection> {
  const url = new URL(value);
  if (!["postgres", "postgresql"].includes(url.protocol.replace(":", ""))) {
    throw new Error("connection string must use postgres:// or postgresql://");
  }
  return {
    host: url.hostname || undefined,
    port: url.port ? Number(url.port) : undefined,
    database: decodeURIComponent(url.pathname.replace(/^\//, "")) || undefined,
    user: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    sslMode: url.searchParams.get("sslmode") || undefined,
  };
}

export function resolveSqlFile(configuredPath: string): string {
  if (path.isAbsolute(configuredPath) && fs.existsSync(configuredPath)) return configuredPath;
  const developmentRoot = path.resolve(__dirname, "..", "..", "..");
  const candidates = [
    configuredPath,
    path.join(developmentRoot, "IobeamAdmin", "Sql", configuredPath),
    path.join(developmentRoot, configuredPath),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(`SQL file not found: ${configuredPath}`);
  }
  return found;
}

function readSql(filePath: string): string {
  return fs.readFileSync(filePath, "utf8");
}

function roleGrantSql(dbName: string, roleName: string, schemas: string[]): string {
  const dbIdent = quoteIdent(dbName);
  const roleIdent = quoteIdent(roleName);
  const roleLiteral = sqlLiteral(roleName);
  const schemaList = schemas.length > 0 ? schemas : ["public"];
  const schemaGrantLines = schemaList.flatMap((schemaName) => {
    const schemaIdent = quoteIdent(schemaName);
    return [
      `GRANT USAGE, CREATE ON SCHEMA ${schemaIdent} TO ${roleIdent};`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schemaIdent} TO ${roleIdent};`,
      `GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA ${schemaIdent} TO ${roleIdent};`,
      `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schemaIdent} TO ${roleIdent};`,
      `GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA ${schemaIdent} TO ${roleIdent};`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schemaIdent} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${roleIdent};`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schemaIdent} GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${roleIdent};`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schemaIdent} GRANT EXECUTE ON FUNCTIONS TO ${roleIdent};`,
    ];
  });
  return [
    "DO $$",
    "BEGIN",
    `  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${roleLiteral}) THEN`,
    `    EXECUTE 'CREATE ROLE ' || quote_ident(${roleLiteral}) || ' LOGIN';`,
    "  ELSE",
    `    EXECUTE 'ALTER ROLE ' || quote_ident(${roleLiteral}) || ' LOGIN';`,
    "  END IF;",
    "END",
    "$$;",
    `GRANT CONNECT ON DATABASE ${dbIdent} TO ${roleIdent};`,
    ...schemaGrantLines,
  ].join("\n");
}

function readRecord(data: unknown, pathParts: ReadonlyArray<string>): Record<string, unknown> {
  let current = data;
  for (const part of pathParts) {
    if (!current || typeof current !== "object") return {};
    current = (current as Record<string, unknown>)[part];
  }
  return current && typeof current === "object" && !Array.isArray(current)
    ? (current as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string {
  return String(value ?? "").trim();
}

function numberValue(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function quoteIdent(value: string): string {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function sqlLiteral(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function connectionKey(connection: PgConnection): string {
  return `${connection.host}:${connection.port}:${connection.database}:${connection.user}`;
}

export function isDbConnectivityError(message: string): boolean {
  return /timed out after|could not connect to server|could not translate host name|connection refused|connect ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ECONNRESET|no route to host|timeout/i.test(message);
}
