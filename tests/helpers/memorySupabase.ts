type Row = Record<string, any>;

type Filter =
  | { type: "eq"; column: string; value: unknown }
  | { type: "neq"; column: string; value: unknown }
  | { type: "in"; column: string; values: unknown[] }
  | { type: "lte"; column: string; value: unknown };

export type MemoryDb = {
  notifications: Row[];
  appointments: Row[];
  practitioners: Row[];
  patients: Row[];
  appointment_type: Row[];
  nextId: number;
  failFailedStatusUpdate?: boolean;
  failEventTypeFilter?: boolean;
  eventTypeFilters?: unknown[][];
};

function matches(row: Row, filters: Filter[]): boolean {
  return filters.every((filter) => {
    const value = row[filter.column];
    if (filter.type === "eq") return value === filter.value;
    if (filter.type === "neq") return value !== filter.value;
    if (filter.type === "in") return filter.values.includes(value);
    if (filter.type === "lte") return String(value) <= String(filter.value);
    return true;
  });
}

function project(row: Row, columns: string | undefined): Row {
  if (!columns || columns.trim() === "*") return { ...row };
  const keys = columns.split(",").map((part) => part.trim()).filter(Boolean);
  const out: Row = {};
  for (const key of keys) out[key] = row[key];
  return out;
}

export function createMemoryDb(seed?: Partial<MemoryDb>): MemoryDb {
  return {
    notifications: seed?.notifications ? seed.notifications.map((row) => ({ ...row })) : [],
    appointments: seed?.appointments ? seed.appointments.map((row) => ({ ...row })) : [],
    practitioners: seed?.practitioners ? seed.practitioners.map((row) => ({ ...row })) : [],
    patients: seed?.patients ? seed.patients.map((row) => ({ ...row })) : [],
    appointment_type: seed?.appointment_type
      ? seed.appointment_type.map((row) => ({ ...row }))
      : [],
    nextId: 1,
    eventTypeFilters: [],
  };
}

export function createMemorySupabase(db: MemoryDb) {
  function tableRows(table: string): Row[] {
    const rows = (db as any)[table];
    if (!rows) throw new Error(`Unknown table ${table}`);
    return rows;
  }

  function makeBuilder(table: string) {
    const filters: Filter[] = [];
    let action: "select" | "insert" | "update" = "select";
    let insertRows: Row[] = [];
    let updateValues: Row = {};
    let selected: string | undefined;
    let orderBy: { column: string; ascending: boolean } | null = null;
    let limitCount: number | null = null;
    let wantSingle = false;
    let returning = false;

    const execute = async () => {
      const rows = tableRows(table);

      if (action === "insert") {
        const inserted = insertRows.map((row) => {
          const stored = {
            status: "pending",
            created_at: new Date().toISOString(),
            ...row,
            id: row.id ?? `n-${db.nextId++}`,
          };
          rows.push(stored);
          return stored;
        });
        const data = returning
          ? inserted.map((row) => project(row, selected))
          : inserted;
        return { data: wantSingle ? data[0] ?? null : data, error: null };
      }

      const matched = rows.filter((row) => matches(row, filters));

      if (
        db.failEventTypeFilter &&
        filters.some((filter) => filter.type === "in" && filter.column === "event_type")
      ) {
        return { data: null, error: { message: "invalid input value for enum notification_event_type" } };
      }

      if (action === "update") {
        if (db.failFailedStatusUpdate && updateValues.status === "failed") {
          return { data: null, error: { message: "update rejected" } };
        }
        for (const row of matched) Object.assign(row, updateValues);
        const data = returning
          ? matched.map((row) => project(row, selected ?? "*"))
          : null;
        return { data, error: null };
      }

      let result = matched.map((row) => project(row, selected));
      if (orderBy) {
        const { column, ascending } = orderBy;
        result = [...result].sort((a, b) => {
          const left = String(a[column] ?? "");
          const right = String(b[column] ?? "");
          return ascending ? left.localeCompare(right) : right.localeCompare(left);
        });
      }
      if (limitCount != null) result = result.slice(0, limitCount);
      if (wantSingle) {
        return { data: result[0] ?? null, error: result[0] ? null : { message: "not found" } };
      }
      return { data: result, error: null };
    };

    const builder: any = {
      select(columns?: string) {
        selected = columns ?? "*";
        returning = true;
        return builder;
      },
      insert(values: Row | Row[]) {
        action = "insert";
        insertRows = Array.isArray(values) ? values : [values];
        return builder;
      },
      update(values: Row) {
        action = "update";
        updateValues = values;
        return builder;
      },
      eq(column: string, value: unknown) {
        filters.push({ type: "eq", column, value });
        return builder;
      },
      neq(column: string, value: unknown) {
        filters.push({ type: "neq", column, value });
        return builder;
      },
      in(column: string, values: unknown[]) {
        filters.push({ type: "in", column, values });
        if (column === "event_type") {
          db.eventTypeFilters = db.eventTypeFilters ?? [];
          db.eventTypeFilters.push(values);
        }
        return builder;
      },
      lte(column: string, value: unknown) {
        filters.push({ type: "lte", column, value });
        return builder;
      },
      order(column: string, options?: { ascending?: boolean }) {
        orderBy = { column, ascending: options?.ascending !== false };
        return builder;
      },
      limit(count: number) {
        limitCount = count;
        return builder;
      },
      single() {
        wantSingle = true;
        return execute();
      },
      then(resolve: any, reject: any) {
        return execute().then(resolve, reject);
      },
    };

    return builder;
  }

  return {
    from: (table: string) => makeBuilder(table),
    auth: {
      admin: {
        generateLink: async () => ({
          data: { properties: { action_link: "https://example.test/continue" } },
          error: null,
        }),
      },
    },
  };
}
