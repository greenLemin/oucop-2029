import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATION_FILENAME_RE = /^(\d{12})_[a-z0-9_]+\.sql$/;
const DEFAULT_MIGRATIONS_DIR = fileURLToPath(
  new URL("../supabase/migrations", import.meta.url),
);
const RESTRICTED_ROLES = ["public", "anon", "authenticated"];
const DYNAMIC_ROUTINE_DDL_RE =
  /\b(?:(?:create\s+(?:or\s+replace\s+)?|alter\s+|drop\s+)(?:function|procedure|routine)|alter\s+default\s+privileges|(?:grant|revoke)\b[^;]*\b(?:execute|functions?|routines?|procedures?)\b)/i;
const TYPE_ALIASES = new Map([
  ["int", "integer"],
  ["int2", "smallint"],
  ["int4", "integer"],
  ["int8", "bigint"],
  ["bool", "boolean"],
  ["float4", "real"],
  ["float8", "double precision"],
  ["decimal", "numeric"],
  ["timestamptz", "timestamp with time zone"],
  ["timetz", "time with time zone"],
  ["varchar", "character varying"],
  ["char", "character"],
]);
const TYPE_WORDS = new Set([
  "anyarray",
  "anyelement",
  "bigint",
  "bigserial",
  "bit",
  "bool",
  "boolean",
  "bytea",
  "char",
  "character",
  "cidr",
  "citext",
  "date",
  "decimal",
  "double",
  "float4",
  "float8",
  "halfvec",
  "inet",
  "int",
  "int2",
  "int4",
  "int8",
  "integer",
  "interval",
  "json",
  "jsonb",
  "macaddr",
  "money",
  "name",
  "numeric",
  "oid",
  "real",
  "record",
  "regclass",
  "regconfig",
  "regprocedure",
  "regtype",
  "smallint",
  "sparsevec",
  "text",
  "time",
  "timestamp",
  "timetz",
  "timestamptz",
  "tsquery",
  "tsvector",
  "uuid",
  "varchar",
  "vector",
  "void",
  "xml",
]);

function isDoStatement(statementStart) {
  return /^do(?:\s|$)/i.test(statementStart);
}

function isFunctionBodyStatement(statementStart) {
  return /^create\s+(?:or\s+replace\s+)?(?:function|procedure)\b/i.test(
    statementStart,
  );
}

function currentStatementStart(out) {
  const lastSemicolon = out.lastIndexOf(";");
  return out.slice(lastSemicolon + 1).trim();
}

function checkDynamicDdlContent(content, filename, errors) {
  const match = DYNAMIC_ROUTINE_DDL_RE.exec(content);
  if (!match) return;
  errors.push(
    `${filename}: dynamic routine DDL/DCL is not allowed inside DO or dollar-quoted blocks ("${match[0].trim()}"); move CREATE/REVOKE/GRANT statements to checked top-level statements`,
  );
}

function analyzeDoBody(body, filename, errors, depth) {
  if (depth > 8) {
    errors.push(`${filename}: DO block nesting exceeds supported depth (8)`);
    return;
  }
  const inner = sanitizeSql(body, filename, errors, depth + 1, true);
  if (DYNAMIC_ROUTINE_DDL_RE.test(inner)) {
    errors.push(
      `${filename}: DO block contains top-level DDL/DCL; move CREATE/REVOKE/GRANT statements out of DO blocks so routine privilege checks can verify them`,
    );
  }
}

/**
 * Strip SQL comments, single-quoted string literals, and dollar-quoted bodies
 * so static DDL/DCL analysis only inspects top-level statements. DO block
 * bodies are recursively inspected for hidden DDL/DCL, and non-function
 * dollar-quoted content is checked for dynamic routine privilege changes.
 */
function sanitizeSql(sql, filename, errors, depth = 0, inDo = false) {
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
      let commentDepth = 1;
      i += 2;
      while (i < len && commentDepth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          commentDepth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          commentDepth -= 1;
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
      let content = "";
      i += 1;
      while (i < len) {
        if (isEscapeString && sql[i] === "\\") {
          content += sql[i + 1] ?? "";
          i += 2;
        } else if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            content += "'";
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          content += sql[i];
          i += 1;
        }
      }
      const statementStart = currentStatementStart(out);
      if (isDoStatement(statementStart)) {
        analyzeDoBody(content, filename, errors, depth);
      } else if (inDo) {
        checkDynamicDdlContent(content, filename, errors);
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
        if (end === -1) {
          errors.push(
            `${filename}: unterminated dollar-quoted block starting with ${tag}`,
          );
        }
        const body = sql.slice(j, end === -1 ? len : end);
        const statementStart = currentStatementStart(out);
        if (isDoStatement(statementStart)) {
          analyzeDoBody(body, filename, errors, depth);
        } else if (!isFunctionBodyStatement(statementStart)) {
          checkDynamicDdlContent(body, filename, errors);
        }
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

function normalizeType(rawType) {
  let value = rawType.trim().toLowerCase().replaceAll('"', "");
  value = value.replace(/\([^)]*\)/g, "");
  value = value.replace(/\b[a-z_][a-z0-9_]*\./g, "");
  value = value.replace(/\s+/g, " ").trim();
  const arrayMatch = /^(.*?)((?:\[\])*)$/.exec(value);
  if (!arrayMatch) return value;
  const base = arrayMatch[1].trim();
  return `${TYPE_ALIASES.get(base) ?? base}${arrayMatch[2]}`;
}

function splitTopLevel(text) {
  const parts = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseArgumentTypes(rawArgs) {
  const trimmed = rawArgs.trim();
  if (!trimmed) return [];
  const argTypes = [];
  for (const rawArg of splitTopLevel(trimmed)) {
    let arg = rawArg.trim();
    if (!arg) continue;
    const modeMatch = /^(in|out|inout|variadic)\s+/i.exec(arg);
    if (modeMatch) {
      const mode = modeMatch[1].toLowerCase();
      arg = arg.slice(modeMatch[0].length).trim();
      if (mode === "out") continue;
    }
    const defaultMatch = /\s+default\s+/i.exec(arg);
    if (defaultMatch) {
      arg = arg.slice(0, defaultMatch.index).trim();
    }
    if (!arg) continue;
    const tokens = arg.split(/\s+/);
    let typeText;
    if (tokens.length === 1) {
      typeText = tokens[0];
    } else {
      const first = tokens[0].toLowerCase();
      const firstBase = first.replace(/\(.*$/, "").replace(/\[\]$/, "");
      if (
        TYPE_WORDS.has(firstBase) ||
        first.includes(".") ||
        first.includes("(") ||
        first.includes("[")
      ) {
        typeText = arg;
      } else {
        typeText = tokens.slice(1).join(" ");
      }
    }
    argTypes.push(normalizeType(typeText));
  }
  return argTypes;
}

function readBalancedParens(sql, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return { content: sql.slice(openIndex + 1, i), end: i + 1 };
      }
    }
  }
  return null;
}

function splitSqlStatements(strippedSql) {
  return strippedSql
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

function findTopLevelKeyword(text, keyword) {
  const lowerText = text.toLowerCase();
  const lowerKeyword = keyword.toLowerCase();
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    if (parenDepth !== 0 || bracketDepth !== 0) continue;
    if (!lowerText.startsWith(lowerKeyword, i)) continue;
    const before = i > 0 ? lowerText[i - 1] : "";
    const after = lowerText[i + lowerKeyword.length] ?? "";
    if (/[a-z0-9_$]/.test(before) || /[a-z0-9_$]/.test(after)) continue;
    return { index: i, length: lowerKeyword.length };
  }
  return null;
}

function parseFunctionSpec(spec) {
  let value = spec.trim();
  let argsRaw = null;
  const openParen = value.indexOf("(");
  if (openParen !== -1) {
    const closeParen = value.lastIndexOf(")");
    if (closeParen === -1 || closeParen < openParen) return null;
    argsRaw = value.slice(openParen + 1, closeParen);
    value = value.slice(0, openParen).trim();
  }
  const nameMatch =
    /^(?:([a-z_][a-z0-9_]*|"[^"]+")\.)?([a-z_][a-z0-9_]*|"[^"]+")$/i.exec(
      value,
    );
  if (!nameMatch) return null;
  const nameKey = normalizeFunctionName(nameMatch[1], nameMatch[2]);
  const identityKey =
    argsRaw === null
      ? null
      : `${nameKey}(${parseArgumentTypes(argsRaw).join(",")})`;
  return {
    nameKey,
    identityKey,
    display: identityKey ?? nameKey,
    hasArgs: argsRaw !== null,
  };
}

function parseRoleList(rawRoles) {
  const withoutTrailingClauses = rawRoles.replace(
    /\s+\b(?:with\s+grant\s+option|granted\s+by|cascade|restrict)\b[\s\S]*$/i,
    "",
  );
  return splitTopLevel(withoutTrailingClauses)
    .map((role) =>
      role
        .trim()
        .replace(/^(?:group|user)\s+/i, "")
        .replaceAll('"', "")
        .toLowerCase(),
    )
    .filter(Boolean);
}

function parseRoutinePrivilegeStatement(statement) {
  const match =
    /^(grant|revoke)\s+([\s\S]*?)\s+on\s+((?:all\s+)?(?:functions?|procedures?|routines?))\b([\s\S]*)$/i.exec(
      statement,
    );
  if (!match) return null;
  const verb = match[1].toLowerCase();
  if (!/\b(?:execute|all)\b/i.test(match[2])) return null;
  if (match[3].trim().toLowerCase().startsWith("all")) return null;
  const direction = verb === "grant" ? "to" : "from";
  const keyword = findTopLevelKeyword(match[4], direction);
  if (!keyword) return null;
  const functions = splitTopLevel(match[4].slice(0, keyword.index).trim())
    .map(parseFunctionSpec)
    .filter((spec) => spec !== null);
  const roles = parseRoleList(
    match[4].slice(keyword.index + keyword.length).trim(),
  );
  if (functions.length === 0 || roles.length === 0) return null;
  return { verb, functions, roles };
}

function checkRpcPrivilegeBoundaries(filename, strippedSql, errors) {
  const createdFunctions = [];
  const createdByName = new Map();
  const createFnRe =
    /\bcreate\s+(?:or\s+replace\s+)?(?:function|procedure)\s+(?:([a-z_][a-z0-9_]*|"[^"]+")\.)?([a-z_][a-z0-9_]*|"[^"]+")\s*/gi;
  let createMatch;
  while ((createMatch = createFnRe.exec(strippedSql)) !== null) {
    const nameKey = normalizeFunctionName(createMatch[1], createMatch[2]);
    let position = createFnRe.lastIndex;
    while (position < strippedSql.length && /\s/.test(strippedSql[position])) {
      position += 1;
    }
    if (strippedSql[position] !== "(") {
      errors.push(
        `${filename}: could not parse argument list for created function ${nameKey}`,
      );
      continue;
    }
    const args = readBalancedParens(strippedSql, position);
    if (!args) {
      errors.push(
        `${filename}: could not parse argument list for created function ${nameKey}`,
      );
      continue;
    }
    const identityKey = `${nameKey}(${parseArgumentTypes(args.content).join(",")})`;
    createdFunctions.push({ nameKey, identityKey });
    let overloads = createdByName.get(nameKey);
    if (!overloads) {
      overloads = new Set();
      createdByName.set(nameKey, overloads);
    }
    overloads.add(identityKey);
    createFnRe.lastIndex = Math.max(createFnRe.lastIndex, args.end);
  }

  const revokedByKey = new Map();
  const grantedByKey = new Map();
  const unqualifiedRevokes = [];
  const unqualifiedGrants = [];
  const addRoles = (map, key, roles) => {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    for (const role of roles) set.add(role);
  };

  for (const statement of splitSqlStatements(strippedSql)) {
    if (/^alter\s+default\s+privileges\b/i.test(statement)) {
      errors.push(
        `${filename}: ALTER DEFAULT PRIVILEGES is not allowed; grant EXECUTE explicitly to service_role per function`,
      );
      continue;
    }
    if (!/^(?:grant|revoke)\b/i.test(statement)) continue;
    const broad =
      /\bon\s+all\s+(?:functions?|procedures?|routines?)\b/i.exec(statement);
    if (broad) {
      errors.push(
        `${filename}: broad routine privilege statement "${broad[0]}" is not allowed; grant or revoke EXECUTE explicitly per function with argument types`,
      );
      continue;
    }
    const parsed = parseRoutinePrivilegeStatement(statement);
    if (!parsed) continue;
    for (const fn of parsed.functions) {
      if (parsed.verb === "grant") {
        for (const role of parsed.roles) {
          if (RESTRICTED_ROLES.includes(role)) {
            errors.push(
              `${filename}: function ${fn.display} must not grant execute to ${role} (service_role only)`,
            );
          }
        }
        if (fn.hasArgs) addRoles(grantedByKey, fn.identityKey, parsed.roles);
        else {
          unqualifiedGrants.push({
            nameKey: fn.nameKey,
            roles: parsed.roles,
          });
        }
      } else if (fn.hasArgs) {
        addRoles(revokedByKey, fn.identityKey, parsed.roles);
      } else {
        unqualifiedRevokes.push({
          nameKey: fn.nameKey,
          roles: parsed.roles,
        });
      }
    }
  }

  const ambiguousReported = new Set();
  for (const operation of [...unqualifiedGrants, ...unqualifiedRevokes]) {
    const overloads = createdByName.get(operation.nameKey);
    if (!overloads || overloads.size <= 1) continue;
    if (ambiguousReported.has(operation.nameKey)) continue;
    ambiguousReported.add(operation.nameKey);
    errors.push(
      `${filename}: unqualified REVOKE/GRANT on function ${operation.nameKey} is ambiguous across ${overloads.size} overloads created in this migration; specify argument types`,
    );
  }

  const checkedIdentities = new Set();
  for (const fn of createdFunctions) {
    if (checkedIdentities.has(fn.identityKey)) continue;
    checkedIdentities.add(fn.identityKey);
    const overloads = createdByName.get(fn.nameKey) ?? new Set();
    const revoked = new Set(revokedByKey.get(fn.identityKey) ?? []);
    const granted = new Set(grantedByKey.get(fn.identityKey) ?? []);
    if (overloads.size === 1) {
      for (const operation of unqualifiedRevokes) {
        if (operation.nameKey !== fn.nameKey) continue;
        for (const role of operation.roles) revoked.add(role);
      }
      for (const operation of unqualifiedGrants) {
        if (operation.nameKey !== fn.nameKey) continue;
        for (const role of operation.roles) granted.add(role);
      }
    }
    const missingRevokes = RESTRICTED_ROLES.filter(
      (role) => !revoked.has(role),
    );
    if (missingRevokes.length > 0) {
      errors.push(
        `${filename}: function ${fn.identityKey} is missing REVOKE ALL/EXECUTE from ${missingRevokes.join(", ")}`,
      );
    }
    if (!granted.has("service_role")) {
      errors.push(
        `${filename}: function ${fn.identityKey} is missing GRANT EXECUTE TO service_role`,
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
    const strippedSql = sanitizeSql(rawSql, file.name, errors);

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
    `Verified ${count} Supabase migrations (naming, unique strictly increasing 12-digit prefixes, non-empty SQL, overload-aware service_role RPC boundaries, broad/default privilege and DO-block checks).`,
  );
}
