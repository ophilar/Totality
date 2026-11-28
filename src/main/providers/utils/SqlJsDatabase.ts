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

/** A provider-owned read-only snapshot shared by overlapping readers.
 * Every successful acquire must be paired with exactly one release.
 * Opening is synchronous after WASM initialization, so publication is atomic.
 */
export class SqlJsReadSnapshot {
  private database: Database | null = null
  private readers = 0

  get current(): Database | null { return this.database }

  retain(): boolean {
    if (!this.database) return false
    this.readers++
    return true
  }

  acquire(open: () => Database): void {
    if (this.retain()) return
    this.database = open()
    this.readers = 1
  }

  release(): void {
    if (this.readers === 0) throw new Error('SQL.js snapshot released without an active reader')
    if (--this.readers === 0) {
      const database = this.database!
      this.database = null
      database.close()
    }
  }
}
