export const MARKET_TABLES = [
  "latest_prices",
  "normalized_price_bars",
  "corporate_actions",
  "normalization_decisions",
] as const;

export const REQUIRED_COLUMNS: Record<(typeof MARKET_TABLES)[number], readonly string[]> = {
  latest_prices: ["ticker", "trading_date", "close", "currency", "exchange", "validation_status", "retrieved_at"],
  normalized_price_bars: ["ticker", "trading_date", "high", "low", "close", "normalization_version", "validation_status"],
  corporate_actions: ["ticker", "action_date", "factor"],
  normalization_decisions: ["ticker", "published_date", "action", "normalization_version"],
};

export const PREPARED_POLICY_NAMES = MARKET_TABLES.map(
  (table) => `market_data_scoring_read_${table}_select`,
);

export const SESSION_IDENTITY_SQL = `
  select
    current_user,
    session_user,
    current_database() as database_name,
    current_setting('server_version') as server_version,
    current_setting('server_version_num') as server_version_num,
    current_setting('transaction_read_only') as transaction_read_only,
    current_setting('default_transaction_read_only') as default_transaction_read_only
`;

export const PUBLIC_SCHEMA_SQL = `
  select nspname
  from pg_catalog.pg_namespace
  where nspname = 'public'
`;

export const MARKET_TABLES_SQL = `
  select
    c.relname as table_name,
    c.relkind,
    pg_catalog.pg_get_userbyid(c.relowner) as owner,
    c.relrowsecurity as rls_enabled,
    c.relforcerowsecurity as rls_forced,
    c.relacl::text as relacl
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relname in ('latest_prices', 'normalized_price_bars', 'corporate_actions', 'normalization_decisions')
  order by c.relname
`;

export const MARKET_COLUMNS_SQL = `
  select
    c.relname as table_name,
    a.attname as column_name,
    pg_catalog.format_type(a.atttypid, a.atttypmod) as data_type,
    a.attnotnull as not_null,
    a.attnum as ordinal_position
  from pg_catalog.pg_attribute a
  join pg_catalog.pg_class c on c.oid = a.attrelid
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relname in ('latest_prices', 'normalized_price_bars', 'corporate_actions', 'normalization_decisions')
    and a.attnum > 0
    and not a.attisdropped
  order by c.relname, a.attnum
`;

export const MARKET_POLICIES_SQL = `
  select
    c.relname as table_name,
    p.polname as policy_name,
    p.polcmd as command,
    p.polpermissive as permissive,
    p.polroles as role_oids,
    pg_catalog.pg_get_expr(p.polqual, p.polrelid) as using_expression,
    pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) as with_check_expression
  from pg_catalog.pg_policy p
  join pg_catalog.pg_class c on c.oid = p.polrelid
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relname in ('latest_prices', 'normalized_price_bars', 'corporate_actions', 'normalization_decisions')
  order by c.relname, p.polname
`;

export const POLICY_ROLES_SQL = `
  select oid, rolname
  from pg_catalog.pg_roles
  where oid = any ($1::oid[])
  order by rolname
`;

export const ROLE_ATTRIBUTES_SQL = `
  select
    r.rolname,
    r.rolcanlogin,
    r.rolinherit,
    r.rolsuper,
    r.rolcreatedb,
    r.rolcreaterole,
    r.rolbypassrls,
    r.rolreplication,
    r.rolconfig
  from pg_catalog.pg_roles r
  where r.rolname in ('canonical_scoring_read', 'market_data_scoring_read')
  order by r.rolname
`;

export const ROLE_MEMBERSHIPS_SQL = `
  select
    granted.rolname as role_name,
    member.rolname as member_name,
    grantor.rolname as grantor_name,
    am.admin_option,
    am.inherit_option,
    am.set_option
  from pg_catalog.pg_auth_members am
  join pg_catalog.pg_roles granted on granted.oid = am.roleid
  join pg_catalog.pg_roles member on member.oid = am.member
  join pg_catalog.pg_roles grantor on grantor.oid = am.grantor
  where granted.rolname in ('canonical_scoring_read', 'market_data_scoring_read')
     or member.rolname in ('canonical_scoring_read', 'market_data_scoring_read')
  order by granted.rolname, member.rolname
`;

export const ROLE_EXISTS_SQL = `
  select
    pg_catalog.to_regrole('canonical_scoring_read') is not null as canonical_scoring_read_exists,
    pg_catalog.to_regrole('market_data_scoring_read') is not null as market_data_scoring_read_exists
`;

export const TABLE_PRIVILEGE_SQL = `
  select
    role_name,
    table_name,
    case
      when pg_catalog.to_regclass('public.' || table_name) is null then null
      when pg_catalog.to_regrole(role_name) is null then null
      else has_table_privilege(role_name, 'public.' || table_name, 'SELECT')
    end as can_select,
    case
      when pg_catalog.to_regclass('public.' || table_name) is null then null
      when pg_catalog.to_regrole(role_name) is null then null
      else has_table_privilege(role_name, 'public.' || table_name, 'INSERT')
    end as can_insert,
    case
      when pg_catalog.to_regclass('public.' || table_name) is null then null
      when pg_catalog.to_regrole(role_name) is null then null
      else has_table_privilege(role_name, 'public.' || table_name, 'UPDATE')
    end as can_update,
    case
      when pg_catalog.to_regclass('public.' || table_name) is null then null
      when pg_catalog.to_regrole(role_name) is null then null
      else has_table_privilege(role_name, 'public.' || table_name, 'DELETE')
    end as can_delete
  from unnest($1::text[]) as role_name
  cross join unnest($2::text[]) as table_name
  order by role_name, table_name
`;

export const CURRENT_USER_TABLE_PRIVILEGE_SQL = `
  select
    table_name,
    case
      when pg_catalog.to_regclass('public.' || table_name) is null then null
      else has_table_privilege(current_user, 'public.' || table_name, 'SELECT')
    end as can_select,
    case
      when pg_catalog.to_regclass('public.' || table_name) is null then null
      else has_table_privilege(current_user, 'public.' || table_name, 'INSERT')
    end as can_insert,
    case
      when pg_catalog.to_regclass('public.' || table_name) is null then null
      else has_table_privilege(current_user, 'public.' || table_name, 'UPDATE')
    end as can_update,
    case
      when pg_catalog.to_regclass('public.' || table_name) is null then null
      else has_table_privilege(current_user, 'public.' || table_name, 'DELETE')
    end as can_delete
  from unnest($1::text[]) as table_name
  order by table_name
`;

export const SCHEMA_PRIVILEGE_SQL = `
  select
    has_schema_privilege(current_user, 'public', 'USAGE') as current_user_public_usage,
    has_schema_privilege(current_user, 'public', 'CREATE') as current_user_public_create,
    has_database_privilege(current_user, current_database(), 'CONNECT') as current_user_connect,
    has_database_privilege(current_user, current_database(), 'CREATE') as current_user_database_create
`;

export type CatalogQueryName =
  | "session"
  | "publicSchema"
  | "tables"
  | "columns"
  | "policies"
  | "roleAttributes"
  | "roleMemberships"
  | "roleExists"
  | "currentUserTablePrivileges"
  | "namedRoleTablePrivileges"
  | "schemaPrivileges";

export type InaccessibleCatalog = {
  query: CatalogQueryName | "policyRoles";
  error: string;
};

export type TableRow = {
  table_name: string;
  relkind: string;
  owner: string;
  rls_enabled: boolean;
  rls_forced: boolean;
  relacl: string | null;
};

export type ColumnRow = {
  table_name: string;
  column_name: string;
  data_type: string;
  not_null: boolean;
  ordinal_position: number;
};

export type PolicyRow = {
  table_name: string;
  policy_name: string;
  command: string;
  permissive: boolean;
  role_oids: number[] | string;
  roles: string[];
  using_expression: string | null;
  with_check_expression: string | null;
};

export type RoleRow = {
  rolname: string;
  rolcanlogin: boolean;
  rolinherit: boolean;
  rolsuper: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolbypassrls: boolean;
  rolreplication: boolean;
  rolconfig: string[] | null;
};

export type MembershipRow = {
  role_name: string;
  member_name: string;
  admin_option: boolean;
  grantor_name?: string;
  inherit_option?: boolean;
  set_option?: boolean;
};

const EXPECTED_ADMIN_MEMBER = "postgres";

export function isExpectedAdminMembership(row: MembershipRow, roleName: string) {
  return row.role_name === roleName && row.member_name === EXPECTED_ADMIN_MEMBER;
}

export function dangerousRoleMemberships(rows: MembershipRow[], roleName: string) {
  return rows.filter((row) => {
    const involvesRole = row.role_name === roleName || row.member_name === roleName;
    return involvesRole && !isExpectedAdminMembership(row, roleName);
  });
}

export function parseRelacl(relacl: string | null | undefined) {
  if (!relacl) return [];
  return relacl
    .replace(/^{|}$/g, "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const [granteeAndPrivs, grantor] = item.split("/");
      const separator = granteeAndPrivs.indexOf("=");
      const grantee = separator === -1 ? "" : granteeAndPrivs.slice(0, separator);
      const privileges = separator === -1 ? granteeAndPrivs : granteeAndPrivs.slice(separator + 1);
      return {
        grantee: grantee || "PUBLIC",
        privileges,
        grantor: grantor ?? null,
      };
    });
}

export function unexplainedMarketGrants(
  tables: TableRow[],
  marketRoleExists: boolean,
) {
  const unexplained: string[] = [];
  for (const table of tables) {
    for (const grant of parseRelacl(table.relacl)) {
      if (grant.grantee === "canonical_scoring_read") {
        unexplained.push(`public.${table.table_name} grants ${grant.privileges} to canonical_scoring_read`);
      }
      if (grant.grantee === "PUBLIC") {
        unexplained.push(`public.${table.table_name} grants ${grant.privileges} to PUBLIC`);
      }
      if (!marketRoleExists && grant.grantee === "market_data_scoring_read") {
        unexplained.push(`public.${table.table_name} grants ${grant.privileges} to market_data_scoring_read before that role exists`);
      }
    }
  }
  return unexplained;
}

export type PrivilegeRow = {
  role_name?: string;
  table_name: string;
  can_select: boolean | null;
  can_insert: boolean | null;
  can_update: boolean | null;
  can_delete: boolean | null;
};

export type CatalogSnapshot = {
  session: {
    current_user: string;
    session_user: string;
    database_name: string;
    server_version: string;
    server_version_num: string;
    transaction_read_only: string;
    default_transaction_read_only: string;
  } | null;
  publicSchemaExists: boolean | null;
  tables: TableRow[] | null;
  columns: ColumnRow[] | null;
  policies: PolicyRow[] | null;
  roles: RoleRow[] | null;
  memberships: MembershipRow[] | null;
  roleExists: {
    canonical_scoring_read_exists: boolean;
    market_data_scoring_read_exists: boolean;
  } | null;
  currentUserTablePrivileges: PrivilegeRow[] | null;
  namedRoleTablePrivileges: PrivilegeRow[] | null;
  schemaPrivileges: Record<string, boolean> | null;
  inaccessible: InaccessibleCatalog[];
};

function decodeCommand(command: string) {
  if (command === "r") return "SELECT";
  if (command === "a") return "INSERT";
  if (command === "w") return "UPDATE";
  if (command === "d") return "DELETE";
  if (command === "*") return "ALL";
  return command;
}

export function normalizePolicyRoleOids(value: number[] | string | null | undefined) {
  if (Array.isArray(value)) return value.map((item) => Number(item));
  if (typeof value !== "string" || value.length === 0) return [];
  return value
    .replace(/^{|}$/g, "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => Number(item));
}

export function evaluateCatalogInspection(snapshot: CatalogSnapshot) {
  const discrepancies: string[] = [];
  const inaccessible = snapshot.inaccessible.map((item) => `${item.query}: ${item.error}`);

  if (!snapshot.session) discrepancies.push("session identity was not inspected");
  if (snapshot.session) {
    if (snapshot.session.current_user !== "canonical_scoring_read" || snapshot.session.session_user !== "canonical_scoring_read") {
      discrepancies.push("session identity is not canonical_scoring_read");
    }
    if (snapshot.session.database_name !== "postgres") discrepancies.push("database is not postgres");
    if (snapshot.session.transaction_read_only !== "on") discrepancies.push("transaction_read_only is not on");
    if (snapshot.session.default_transaction_read_only !== "on") discrepancies.push("default_transaction_read_only is not on");
    if (!snapshot.session.server_version.startsWith("17.12")) {
      discrepancies.push(`PostgreSQL version is ${snapshot.session.server_version}, expected 17.12`);
    }
  }
  if (snapshot.publicSchemaExists !== true) discrepancies.push("public schema was not confirmed");

  const tables = snapshot.tables ?? [];
  const columns = snapshot.columns ?? [];
  const policies = snapshot.policies ?? [];
  const tableResults = MARKET_TABLES.map((table) => {
    const row = tables.find((item) => item.table_name === table) ?? null;
    const presentColumns = columns.filter((item) => item.table_name === table).map((item) => item.column_name);
    const missingColumns = REQUIRED_COLUMNS[table].filter((column) => !presentColumns.includes(column));
    const tablePolicies = policies
      .filter((item) => item.table_name === table)
      .map((item) => ({
        ...item,
        command_name: decodeCommand(item.command),
      }));
    if (!row) discrepancies.push(`required table public.${table} is missing or not visible`);
    if (row && row.relkind !== "r") discrepancies.push(`public.${table} is not an ordinary table`);
    if (row && !row.rls_enabled) discrepancies.push(`public.${table} has RLS disabled`);
    if (row && row.rls_forced) discrepancies.push(`public.${table} has FORCE RLS`);
    if (missingColumns.length > 0) {
      discrepancies.push(`public.${table} is missing required columns: ${missingColumns.join(", ")}`);
    }
    return {
      table,
      exists: Boolean(row),
      owner: row?.owner ?? null,
      relkind: row?.relkind ?? null,
      rlsEnabled: row?.rls_enabled ?? null,
      rlsForced: row?.rls_forced ?? null,
      relacl: row?.relacl ?? null,
      columns: columns.filter((item) => item.table_name === table),
      requiredColumns: REQUIRED_COLUMNS[table],
      missingColumns,
      policies: tablePolicies,
    };
  });

  if (snapshot.tables === null) discrepancies.push("table catalog was inaccessible");
  if (snapshot.columns === null) discrepancies.push("column catalog was inaccessible");
  if (snapshot.policies === null) discrepancies.push("policy catalog was inaccessible");

  const unexpectedPolicies = policies.filter((policy) => {
    const expectedName = `market_data_scoring_read_${policy.table_name}_select`;
    const exclusiveRole = policy.roles.length === 1 && policy.roles[0] === "market_data_scoring_read";
    return !(
      policy.policy_name === expectedName
      && policy.command === "r"
      && policy.permissive
      && exclusiveRole
      && policy.using_expression === "true"
      && policy.with_check_expression == null
    );
  });
  if (unexpectedPolicies.length > 0) {
    discrepancies.push(
      `unexpected existing policies: ${unexpectedPolicies.map((policy) => `${policy.table_name}.${policy.policy_name}`).join(", ")}`,
    );
  }

  const currentPrivileges = snapshot.currentUserTablePrivileges ?? [];
  const canonicalSelect = MARKET_TABLES.map((table) => {
    const row = currentPrivileges.find((item) => item.table_name === table);
    return { table, canSelect: row?.can_select ?? null };
  });
  if (snapshot.currentUserTablePrivileges === null) {
    discrepancies.push("canonical_scoring_read market-table privileges were inaccessible");
  } else if (canonicalSelect.some((item) => item.canSelect === true)) {
    discrepancies.push("canonical_scoring_read has SELECT on one or more market tables");
  } else if (canonicalSelect.some((item) => item.canSelect == null)) {
    discrepancies.push("canonical_scoring_read market-table SELECT could not be fully determined");
  }

  const marketRole = snapshot.roles?.find((role) => role.rolname === "market_data_scoring_read") ?? null;
  const marketRoleExists = snapshot.roleExists?.market_data_scoring_read_exists ?? Boolean(marketRole);
  const marketMemberships = dangerousRoleMemberships(snapshot.memberships ?? [], "market_data_scoring_read");
  if (snapshot.roleExists === null) discrepancies.push("role existence catalog was inaccessible");
  if (snapshot.roles === null) discrepancies.push("role attributes were inaccessible");
  if (snapshot.memberships === null) discrepancies.push("role memberships were inaccessible");

  const canonicalRole = snapshot.roles?.find((role) => role.rolname === "canonical_scoring_read") ?? null;
  if (snapshot.roles && !canonicalRole) {
    discrepancies.push("canonical_scoring_read role attributes were not found");
  }
  if (canonicalRole) {
    if (canonicalRole.rolinherit) discrepancies.push("canonical_scoring_read is not NOINHERIT");
    if (canonicalRole.rolsuper) discrepancies.push("canonical_scoring_read is not NOSUPERUSER");
    if (canonicalRole.rolbypassrls) discrepancies.push("canonical_scoring_read is not NOBYPASSRLS");
    if (canonicalRole.rolcreatedb || canonicalRole.rolcreaterole || canonicalRole.rolreplication) {
      discrepancies.push("canonical_scoring_read attributes are broader than the approved least-privilege set");
    }
  }

  const unexplainedGrants = unexplainedMarketGrants(tables, marketRoleExists);
  if (unexplainedGrants.length > 0) {
    discrepancies.push(`unexplained grants: ${unexplainedGrants.join("; ")}`);
  }

  let roleNameStatus: "available" | "safely-reusable" | "incompatible" | "unknown" = "unknown";
  if (snapshot.roleExists) {
    if (!marketRoleExists) {
      roleNameStatus = "available";
    } else if (
      marketRole
      && !marketRole.rolinherit
      && !marketRole.rolsuper
      && !marketRole.rolcreatedb
      && !marketRole.rolcreaterole
      && !marketRole.rolbypassrls
      && !marketRole.rolreplication
      && marketMemberships.length === 0
    ) {
      roleNameStatus = "safely-reusable";
    } else {
      roleNameStatus = "incompatible";
      discrepancies.push("existing market_data_scoring_read is not in the exact prepared reusable state");
    }
  }

  if (marketRoleExists) {
    const named = snapshot.namedRoleTablePrivileges ?? [];
    const extra = named.filter((row) => row.role_name === "market_data_scoring_read" && (
      row.can_insert === true || row.can_update === true || row.can_delete === true
    ));
    if (extra.length > 0) discrepancies.push("market_data_scoring_read has unexpected write privileges");
  }

  const canonicalMemberships = dangerousRoleMemberships(snapshot.memberships ?? [], "canonical_scoring_read");
  if (canonicalMemberships.length > 0) {
    discrepancies.push("canonical_scoring_read has unexpected role memberships");
  }

  const requiredCatalogAvailable = inaccessible.length === 0
    && snapshot.tables !== null
    && snapshot.columns !== null
    && snapshot.policies !== null
    && snapshot.currentUserTablePrivileges !== null
    && snapshot.roleExists !== null
    && snapshot.roles !== null
    && snapshot.memberships !== null;

  const proposalCompatible = requiredCatalogAvailable
    && discrepancies.length === 0
    && (roleNameStatus === "available" || roleNameStatus === "safely-reusable")
    && tableResults.every((table) => table.exists && table.rlsEnabled === true && table.rlsForced === false && table.missingColumns.length === 0)
    && canonicalSelect.every((item) => item.canSelect === false);

  return {
    result: proposalCompatible ? "PASS" : "BLOCKED",
    proposalCompatible,
    roleNameStatus,
    tableResults,
    canonicalScoringReadMarketSelect: canonicalSelect,
    unexpectedPolicies,
    inaccessibleCatalog: snapshot.inaccessible,
    discrepancies: [...discrepancies, ...inaccessible.map((item) => `inaccessible catalog: ${item}`)],
  };
}
