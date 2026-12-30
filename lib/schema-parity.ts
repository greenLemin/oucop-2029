import { database } from "../db";
import contract from "./schema-parity-contract.json";

export interface LocalMigrationSpec {
  readonly version: string;
  readonly filename: string;
}

export interface RpcSpec {
  readonly schema: string;
  readonly name: string;
  readonly argTypes: readonly string[];
  readonly description: string;
}

export interface ColumnSpec {
  readonly schema: string;
  readonly table: string;
  readonly column: string;
  readonly dataType?: string;
  readonly isGenerated?: string;
  readonly description: string;
}

export interface IndexSpec {
  readonly schema: string;
  readonly table: string;
  readonly name: string;
  readonly accessMethod?: string;
}

export interface SchemaFunctionSnapshot {
  schema: string;
  name: string;
  signature?: string;
  argTypes?: string[];
  argCount?: number;
  serviceRoleExecute?: boolean;
  anonExecute?: boolean;
  authenticatedExecute?: boolean;
  publicExecute?: boolean;
}

export interface SchemaColumnSnapshot {
  schema: string;
  table: string;
  column: string;
  dataType?: string;
  isGenerated?: string;
}

export interface SchemaIndexSnapshot {
  schema: string;
  table: string;
  name: string;
  isValid?: boolean;
  isReady?: boolean;
  accessMethod?: string;
}

export interface SchemaSnapshot {
  extensions?: string[];
  schemas?: string[];
  roles?: string[];
  migrationsTableExists?: boolean;
  appliedMigrations?: string[];
  functions?: SchemaFunctionSnapshot[];
  columns?: SchemaColumnSnapshot[];
  indexes?: SchemaIndexSnapshot[];
}

export interface SchemaParitySummary {
  localMigrationCount: number;
  appliedMigrationCount: number;
  publicRoutineCount: number;
  checkedRpcCount: number;
  checkedColumnCount: number;
  checkedIndexCount: number;
}

export interface SchemaParityEvaluation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  info: string[];
  summary: SchemaParitySummary;
}

export interface RuntimeSchemaParityReport extends SchemaParityEvaluation {
  checkedAt: string;
  rpcAvailable: boolean;
}

export interface EvaluateRuntimeParityOptions {
  localMigrations?: readonly LocalMigrationSpec[];
  allowedRemoteMigrations?: ReadonlyMap<string, string> | ReadonlySet<string>;
  strictRemote?: boolean;
  requireVectorExtension?: boolean;
}

export type SchemaParityRpcCaller = (
  signal?: AbortSignal,
) => Promise<{
  data: unknown;
  error: { message?: string; code?: string } | null;
}>;

export interface SchemaParityLogger {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export const EXPECTED_LOCAL_MIGRATIONS: readonly LocalMigrationSpec[] =
  contract.expectedMigrations;

export const EXPECTED_OUT_OF_BAND_REMOTE_MIGRATIONS: ReadonlyMap<
  string,
  string
> = new Map(Object.entries(contract.expectedOutOfBandRemoteMigrations));

export const REQUIRED_RPCS: readonly RpcSpec[] = contract.requiredRpcs;
export const FORBIDDEN_LEGACY_RPCS: readonly RpcSpec[] =
  contract.forbiddenLegacyRpcs;
export const REQUIRED_COLUMNS: readonly ColumnSpec[] = contract.requiredColumns;
export const REQUIRED_INDEXES: readonly IndexSpec[] = contract.requiredIndexes;

const DEFAULT_PARITY_RPC_TIMEOUT_MS = 5_000;

function formatRpcSignature(
  schema: string,
  name: string,
  argTypes: readonly string[],
): string {
  return `${schema}.${name}(${argTypes.join(", ")})`;
}

function sameArgTypes(
  actual: readonly string[] | undefined,
  expected: readonly string[],
): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (String(actual[i]).toLowerCase() !== String(expected[i]).toLowerCase()) {
      return false;
    }
  }
  return true;
}

export function evaluateRuntimeSchemaParity(
  snapshot: SchemaSnapshot,
  options: EvaluateRuntimeParityOptions = {},
): SchemaParityEvaluation {
  const {
    localMigrations = EXPECTED_LOCAL_MIGRATIONS,
    allowedRemoteMigrations = EXPECTED_OUT_OF_BAND_REMOTE_MIGRATIONS,
    strictRemote = false,
    requireVectorExtension = true,
  } = options;

  const errors: string[] = [];
  const warnings: string[] = [];
  const info: string[] = [];

  const extensions = new Set(snapshot.extensions ?? []);
  const schemas = new Set(snapshot.schemas ?? []);
  const roles = new Set(snapshot.roles ?? []);
  const appliedMigrations = new Set(
    (snapshot.appliedMigrations ?? []).map((v) => String(v)),
  );
  const functions = snapshot.functions ?? [];
  const columns = snapshot.columns ?? [];
  const indexes = snapshot.indexes ?? [];

  if (localMigrations.length === 0) {
    errors.push("No local SQL migrations configured in schema parity contract.");
  }

  if (requireVectorExtension && !extensions.has("vector")) {
    errors.push("Expected PostgreSQL extension 'vector' to be installed.");
  }
  if (!schemas.has("study")) {
    errors.push("Expected private schema 'study' to exist.");
  }
  for (const requiredRole of ["anon", "authenticated", "service_role"]) {
    if (!roles.has(requiredRole)) {
      errors.push(`Expected Supabase role '${requiredRole}' to exist.`);
    }
  }

  if (!snapshot.migrationsTableExists) {
    errors.push(
      "Expected table 'supabase_migrations.schema_migrations' to exist.",
    );
  } else {
    const localVersionSet = new Set(localMigrations.map((m) => m.version));
    const missingMigrations = localMigrations.filter(
      (m) => !appliedMigrations.has(m.version),
    );
    for (const missing of missingMigrations) {
      errors.push(
        `Missing applied migration ${missing.version} (${missing.filename}) in supabase_migrations.schema_migrations.`,
      );
    }

    const remoteOnly = [...appliedMigrations]
      .filter((version) => !localVersionSet.has(version))
      .sort();

    for (const version of remoteOnly) {
      const knownLabel =
        allowedRemoteMigrations instanceof Map
          ? allowedRemoteMigrations.get(version)
          : allowedRemoteMigrations.has(version)
            ? "allowed"
            : undefined;
      if (knownLabel !== undefined) {
        info.push(
          `Expected out-of-band remote migration recorded: ${version}${knownLabel && knownLabel !== "allowed" ? ` (${knownLabel})` : ""}.`,
        );
      } else {
        const message = `Unexpected remote-only migration recorded in supabase_migrations.schema_migrations: ${version}.`;
        if (strictRemote) {
          errors.push(message);
        } else {
          warnings.push(message);
        }
      }
    }
  }

  for (const required of REQUIRED_RPCS) {
    const matched = functions.find(
      (fn) =>
        fn.schema === required.schema &&
        fn.name === required.name &&
        sameArgTypes(fn.argTypes, required.argTypes),
    );
    if (!matched) {
      const existingOverloads = functions
        .filter(
          (fn) => fn.schema === required.schema && fn.name === required.name,
        )
        .map((fn) =>
          formatRpcSignature(fn.schema, fn.name, fn.argTypes ?? []),
        );
      const foundSuffix =
        existingOverloads.length > 0
          ? ` (found: ${existingOverloads.join("; ")})`
          : " (not found)";
      errors.push(
        `Missing required RPC signature ${formatRpcSignature(required.schema, required.name, required.argTypes)} — ${required.description}${foundSuffix}.`,
      );
    }
  }

  for (const forbidden of FORBIDDEN_LEGACY_RPCS) {
    const matched = functions.find(
      (fn) =>
        fn.schema === forbidden.schema &&
        fn.name === forbidden.name &&
        sameArgTypes(fn.argTypes, forbidden.argTypes),
    );
    if (matched) {
      errors.push(
        `Forbidden legacy RPC overload still present: ${formatRpcSignature(forbidden.schema, forbidden.name, forbidden.argTypes)} — ${forbidden.description}.`,
      );
    }
  }

  const columnMap = new Map(
    columns.map((col) => [`${col.schema}.${col.table}.${col.column}`, col]),
  );
  for (const required of REQUIRED_COLUMNS) {
    const key = `${required.schema}.${required.table}.${required.column}`;
    const col = columnMap.get(key);
    if (!col) {
      errors.push(
        `Missing required column ${key} — ${required.description}.`,
      );
      continue;
    }
    if (
      required.dataType &&
      String(col.dataType).toLowerCase() !== required.dataType.toLowerCase()
    ) {
      errors.push(
        `Column ${key} has data_type '${col.dataType}', expected '${required.dataType}'.`,
      );
    }
    if (
      required.isGenerated &&
      String(col.isGenerated).toUpperCase() !==
        required.isGenerated.toUpperCase()
    ) {
      errors.push(
        `Column ${key} has is_generated '${col.isGenerated}', expected '${required.isGenerated}'.`,
      );
    }
  }

  const indexMap = new Map(
    indexes.map((idx) => [`${idx.schema}.${idx.name}`, idx]),
  );
  for (const required of REQUIRED_INDEXES) {
    const key = `${required.schema}.${required.name}`;
    const idx = indexMap.get(key);
    if (!idx) {
      errors.push(
        `Missing required index ${key} on ${required.schema}.${required.table}.`,
      );
      continue;
    }
    if (idx.table !== required.table) {
      errors.push(
        `Index ${key} is attached to table '${idx.table}', expected '${required.table}'.`,
      );
    }
    if (!idx.isValid || !idx.isReady) {
      errors.push(
        `Index ${key} is not valid/ready (indisvalid=${idx.isValid}, indisready=${idx.isReady}).`,
      );
    }
    if (
      required.accessMethod &&
      String(idx.accessMethod).toLowerCase() !==
        required.accessMethod.toLowerCase()
    ) {
      errors.push(
        `Index ${key} uses access method '${idx.accessMethod}', expected '${required.accessMethod}'.`,
      );
    }
  }

  if (functions.length === 0) {
    errors.push("Expected at least one public routine to exist.");
  }
  for (const fn of functions) {
    const sig =
      fn.signature ||
      formatRpcSignature(fn.schema, fn.name, fn.argTypes ?? []);
    if (!fn.serviceRoleExecute) {
      errors.push(`Expected service_role to have EXECUTE on ${sig}.`);
    }
    if (fn.anonExecute) {
      errors.push(`anon must not have EXECUTE on ${sig}.`);
    }
    if (fn.authenticatedExecute) {
      errors.push(`authenticated must not have EXECUTE on ${sig}.`);
    }
    if (fn.publicExecute) {
      errors.push(`PUBLIC must not have EXECUTE on ${sig}.`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    info,
    summary: {
      localMigrationCount: localMigrations.length,
      appliedMigrationCount: appliedMigrations.size,
      publicRoutineCount: functions.length,
      checkedRpcCount: REQUIRED_RPCS.length,
      checkedColumnCount: REQUIRED_COLUMNS.length,
      checkedIndexCount: REQUIRED_INDEXES.length,
    },
  };
}

function emptyFailureReport(
  checkedAt: string,
  errorMessage: string,
  localMigrations: readonly LocalMigrationSpec[],
): RuntimeSchemaParityReport {
  return {
    ok: false,
    checkedAt,
    rpcAvailable: false,
    errors: [errorMessage],
    warnings: [],
    info: [],
    summary: {
      localMigrationCount: localMigrations.length,
      appliedMigrationCount: 0,
      publicRoutineCount: 0,
      checkedRpcCount: REQUIRED_RPCS.length,
      checkedColumnCount: REQUIRED_COLUMNS.length,
      checkedIndexCount: REQUIRED_INDEXES.length,
    },
  };
}

function defaultRpcCaller(signal?: AbortSignal) {
  let query = database().rpc("schema_parity_status");
  if (signal) {
    query = query.abortSignal(signal);
  }
  return query;
}

export async function checkRuntimeSchemaParity(options: {
  rpcCaller?: SchemaParityRpcCaller;
  signal?: AbortSignal;
  timeoutMs?: number;
  evaluateOptions?: EvaluateRuntimeParityOptions;
} = {}): Promise<RuntimeSchemaParityReport> {
  const checkedAt = new Date().toISOString();
  const localMigrations =
    options.evaluateOptions?.localMigrations ?? EXPECTED_LOCAL_MIGRATIONS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PARITY_RPC_TIMEOUT_MS;
  const signals: AbortSignal[] = [];
  if (options.signal) signals.push(options.signal);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    signals.push(AbortSignal.timeout(timeoutMs));
  }
  const effectiveSignal =
    signals.length === 0
      ? undefined
      : signals.length === 1
        ? signals[0]
        : AbortSignal.any(signals);

  const caller = options.rpcCaller ?? defaultRpcCaller;
  let data: unknown;
  let error: { message?: string; code?: string } | null;
  try {
    const result = await caller(effectiveSignal);
    data = result.data;
    error = result.error;
  } catch (caught) {
    const detail = caught instanceof Error ? caught.message : String(caught);
    return emptyFailureReport(
      checkedAt,
      `Failed to invoke public.schema_parity_status(): ${detail}`,
      localMigrations,
    );
  }

  if (error) {
    const codeSuffix = error.code ? ` (${error.code})` : "";
    return emptyFailureReport(
      checkedAt,
      `public.schema_parity_status() RPC failed${codeSuffix}: ${error.message ?? "Unknown error"}`,
      localMigrations,
    );
  }

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return emptyFailureReport(
      checkedAt,
      "public.schema_parity_status() returned an invalid snapshot payload.",
      localMigrations,
    );
  }

  const evaluation = evaluateRuntimeSchemaParity(
    data as SchemaSnapshot,
    options.evaluateOptions,
  );
  return {
    ...evaluation,
    checkedAt,
    rpcAvailable: true,
  };
}

export class SchemaParityDriftError extends Error {
  readonly cron: string;
  readonly report: RuntimeSchemaParityReport;

  constructor(cron: string, report: RuntimeSchemaParityReport) {
    const preview = report.errors.slice(0, 3).join("; ");
    const extra =
      report.errors.length > 3 ? ` (+${report.errors.length - 3} more)` : "";
    const reason = report.rpcAvailable
      ? `Schema parity drift detected during cron "${cron}"`
      : `Schema parity RPC unavailable during cron "${cron}"`;
    super(preview ? `${reason}: ${preview}${extra}` : reason);
    this.name = "SchemaParityDriftError";
    this.cron = cron;
    this.report = report;
  }
}

export async function runScheduledSchemaParityCheck(options: {
  cron: string;
  rpcCaller?: SchemaParityRpcCaller;
  logger?: SchemaParityLogger;
  timeoutMs?: number;
  evaluateOptions?: EvaluateRuntimeParityOptions;
  failOnDrift?: boolean;
}): Promise<RuntimeSchemaParityReport> {
  const logger = options.logger ?? console;
  let report: RuntimeSchemaParityReport;
  try {
    report = await checkRuntimeSchemaParity({
      rpcCaller: options.rpcCaller,
      timeoutMs: options.timeoutMs,
      evaluateOptions: options.evaluateOptions,
    });
  } catch (caught) {
    const checkedAt = new Date().toISOString();
    const message = caught instanceof Error ? caught.message : String(caught);
    report = emptyFailureReport(
      checkedAt,
      `Unexpected schema parity check error: ${message}`,
      options.evaluateOptions?.localMigrations ?? EXPECTED_LOCAL_MIGRATIONS,
    );
  }

  if (!report.ok) {
    logger.error("schema_parity_drift", {
      cron: options.cron,
      checkedAt: report.checkedAt,
      rpcAvailable: report.rpcAvailable,
      errorCount: report.errors.length,
      errors: report.errors,
      warnings: report.warnings,
      summary: report.summary,
    });
    if (options.failOnDrift) {
      throw new SchemaParityDriftError(options.cron, report);
    }
  } else if (report.warnings.length > 0) {
    logger.warn("schema_parity_warning", {
      cron: options.cron,
      checkedAt: report.checkedAt,
      warnings: report.warnings,
      summary: report.summary,
    });
  }
  return report;
}
