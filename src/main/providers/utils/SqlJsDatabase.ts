import type { Database, SqlJsStatic } from 'sql.js'

// Shared WASM runtime, not shared external database handles. Provider-specific
// snapshots and schema adaptations remain owned by the respective providers.
let initialization: Promise<SqlJsStatic> | undefined

export function loadSqlJs(): Promise<SqlJsStatic> {
  if (!initialization) {
    initialization = import('sql.js').then(({ default: initialize }) => initialize()).catch(error => {
      initialization = undefined
      throw error
    })
  }
  return initialization
}

export function querySqlJs<T>(database: Database, sql: string, params: (string | number | null)[] = []): T[] {
  const statement = database.prepare(sql)
  try {
    if (params.length) statement.bind(params)
    const rows: T[] = []
    while (statement.step()) rows.push(statement.getAsObject() as T)
    return rows
  } finally {
    statement.free()
  }
}
