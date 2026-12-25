import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATION_FILENAME_RE = /^(\d{12})_[a-z0-9_]+\.sql$/;
const DEFAULT_MIGRATIONS_DIR = fileURLToPath(
  new URL("../supabase/migrations", import.meta.url),
);
const RESTRICTED_ROLES = ["public", "anon", "authenticated"];

/**
 * Strip SQL comments, single-quoted string literals, and dollar-quoted bodies
 * so static DDL/DCL analysis only inspects top-level statements.
 */
function stripSqlNoise(sql) {
  let out = "";
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comment: -- ...
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }

    // Block comment: /* ... */ (supports PostgreSQL nesting)
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }

    // Single-quoted string literal: '...' (with '' or E'...' backslash escapes)
    if (ch === "'") {
      const prev = i > 0 ? sql[i - 1] : "";
      const prevPrev = i > 1 ? sql[i - 2] : "";
      const isEscapeString =
        (prev === "e" || prev === "E") && !/[A-Za-z0-9_$]/.test(prevPrev);
      i += 1;
      while (i < len) {
        if (isEscapeString && sql[i] === "\\") {
          i += 2;
        } else if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      out += " '' ";
      continue;
    }

    // Dollar-quoted literal/body: $$ ... $$ or $tag$ ... $tag$
    if (ch === "$") {
      let j = i + 1;
      let tag = "";
      if (sql[j] === "$") {
        tag = "$$";
        j += 1;
      } else if (j < len && /[A-Za-z_]/.test(sql[j])) {
        j += 1;
        while (j < len && /[A-Za-z0-9_]/.test(sql[j])) j += 1;
        if (sql[j] === "$") {
          tag = sql.slice(i, j + 1);
          j += 1;
        }
      }
      if (tag) {
        const end = sql.indexOf(tag, j);
        i = end === -1 ? len : end + tag.length;
        out += " $$ $$ ";
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function normalizeFunctionName(rawSchema, rawName) {
  const schema = (rawSchema || "public").replaceAll('"', "").toLowerCase();
  const name = rawName.replaceAll('"', "").toLowerCase();
  return `${schema}.${name}`;
}

function parseRoleList(rawRoles) {
  return rawRoles
    .split(",")
    .map((role) => role.trim().replaceAll('"', "").toLowerCase())
    .filter(Boolean);
}

function checkRpcPrivilegeBoundaries(filename, strippedSql, errors) {
  const createdFunctions = new Set();
  const createFnRe =
    /\bcreate\s+(?:or\s+replace\s+)?function\s+(?:([a-z_][a-z0-9_]*|"[^"]+")\.)?([a-z_][a-z0-9_]*|"[^"]+")\s*\(/gi;

  for (const match of strippedSql.matchAll(createFnRe)) {
    createdFunctions.add(normalizeFunctionName(match[1], match[2]));
  }

  const revokedRolesByFn = new Map();
  const revokeRe =
    /\brevoke\s+(?:all(?:\s+privileges)?|execute)\s+on\s+function\s+(?:([a-z_][a-z0-9_]*|"[^"]+")\.)?([a-z_][a-z0-9_]*|"[^"]+")(?:\s*\([^)]*\))?\s+from\s+([^;]+)/gi;

  for (const match of strippedSql.matchAll(revokeRe)) {
    const fnName = normalizeFunctionName(match[1], match[2]);
    const roles = parseRoleList(match[3]);
    let set = revokedRolesByFn.get(fnName);
    if (!set) {
      set = new Set();
      revokedRolesByFn.set(fnName, set);
    }
    for (const role of roles) set.add(role);
  }

  const grantedRolesByFn = new Map();
  const grantRe =
    /\bgrant\s+(?:all(?:\s+privileges)?|execute)\s+on\s+function\s+(?:([a-z_][a-z0-9_]*|"[^"]+")\.)?([a-z_][a-z0-9_]*|"[^"]+")(?:\s*\([^)]*\))?\s+to\s+([^;]+)/gi;

  for (const match of strippedSql.matchAll(grantRe)) {
    const fnName = normalizeFunctionName(match[1], match[2]);
    const roles = parseRoleList(match[3]);
    let set = grantedRolesByFn.get(fnName);
    if (!set) {
      set = new Set();
      grantedRolesByFn.set(fnName, set);
    }
    for (const role of roles) {
      set.add(role);
      if (RESTRICTED_ROLES.includes(role)) {
        errors.push(
          `${filename}: function ${fnName} must not grant execute to ${role} (service_role only)`,
        );
      }
    }
  }

  for (const fnName of createdFunctions) {
    const revoked = revokedRolesByFn.get(fnName) ?? new Set();
    const missingRevokes = RESTRICTED_ROLES.filter((role) => !revoked.has(role));
    if (missingRevokes.length > 0) {
      errors.push(
        `${filename}: function ${fnName} is missing REVOKE ALL/EXECUTE from ${missingRevokes.join(", ")}`,
      );
    }

    const granted = grantedRolesByFn.get(fnName) ?? new Set();
    if (!granted.has("service_role")) {
      errors.push(
        `${filename}: function ${fnName} is missing GRANT EXECUTE TO service_role`,
      );
    }
  }
}

export async function verifyMigrations(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const errors = [];

  if (entries.length === 0) {
    errors.push(`No migration files found in ${migrationsDir}`);
    return { count: 0, errors };
  }

  const validFiles = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      errors.push(
        `Unexpected non-file entry in migrations directory: ${entry.name}`,
      );
      continue;
    }

    const match = MIGRATION_FILENAME_RE.exec(entry.name);
    if (!match) {
      errors.push(
        `Invalid migration filename "${entry.name}": expected ^\\d{12}_[a-z0-9_]+\\.sql$`,
      );
      continue;
    }

    validFiles.push({
      name: entry.name,
      prefix: match[1],
      prefixNum: BigInt(match[1]),
    });
  }

  validFiles.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const seenPrefixes = new Map();
  let previous = null;

  for (const file of validFiles) {
    const existing = seenPrefixes.get(file.prefix);
    if (existing) {
      errors.push(
        `Duplicate 12-digit migration prefix ${file.prefix}: "${existing}" and "${file.name}"`,
      );
    } else {
      seenPrefixes.set(file.prefix, file.name);
    }

    if (previous && file.prefixNum <= previous.prefixNum) {
      errors.push(
        `Migration prefixes must be strictly increasing: "${previous.name}" (${previous.prefix}) followed by "${file.name}" (${file.prefix})`,
      );
    }
    previous = file;

    const fullPath = path.join(migrationsDir, file.name);
    const rawSql = await readFile(fullPath, "utf8");
    const strippedSql = stripSqlNoise(rawSql);

    if (strippedSql.trim().length === 0) {
      errors.push(`Migration "${file.name}" is empty (no executable SQL)`);
      continue;
    }

    checkRpcPrivilegeBoundaries(file.name, strippedSql, errors);
  }

  return { count: validFiles.length, errors };
}

function parseCliDir(argv) {
  const dirIndex = argv.indexOf("--dir");
  if (dirIndex === -1) return DEFAULT_MIGRATIONS_DIR;
  const target = argv[dirIndex + 1];
  if (!target) {
    throw new Error("Missing path argument after --dir");
  }
  return path.resolve(target);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const migrationsDir = parseCliDir(process.argv.slice(2));
  const { count, errors } = await verifyMigrations(migrationsDir);

  if (errors.length > 0) {
    console.error("Supabase migration verification failed:");
    for (const error of errors) {
      console.error(`  - ${error}`);
    }
    process.exit(1);
  }

  console.log(
    `Verified ${count} Supabase migrations (naming, unique strictly increasing 12-digit prefixes, non-empty SQL, service_role RPC boundaries).`,
  );
}
