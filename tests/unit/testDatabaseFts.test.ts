import { describe, expect, it } from 'vitest'
import { createEmptyTestDatabase, createTestDatabase, type TestDatabase } from '../helpers/testDatabase'

describe('test database FTS5 support', () => {
  it('creates an FTS5 index and returns MATCH results', async () => {
    const db = await createTestDatabase()
    try {
      db.exec("CREATE VIRTUAL TABLE media_search USING fts5(title, tokenize='unicode61')")
      db.prepare('INSERT INTO media_search(title) VALUES (?)').run('The Fellowship of the Ring')

      expect(db.prepare("SELECT title FROM media_search WHERE media_search MATCH ?").all('Fellowship'))
        .toEqual([{ title: 'The Fellowship of the Ring' }])
    } finally {
      db.close()
    }
  })
})


it('keeps fresh SQLite handles independent and leaves schema ownership explicit', async () => {
  const opened: TestDatabase[] = []
  try {
    const empty = await createEmptyTestDatabase()
    opened.push(empty)
    expect(empty.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='settings'").get()).toBeUndefined()
    const first = await createTestDatabase()
    opened.push(first)
    first.prepare("INSERT INTO settings (key, value) VALUES ('isolated_test_marker', 'first')").run()
    const second = await createTestDatabase()
    opened.push(second)
    expect(second.prepare("SELECT value FROM settings WHERE key='isolated_test_marker'").get()).toBeUndefined()
    expect(first.prepare("SELECT value FROM settings WHERE key='isolated_test_marker'").get()).toEqual({ value: 'first' })
  } finally {
    for (const db of opened) db.close()
  }
})
