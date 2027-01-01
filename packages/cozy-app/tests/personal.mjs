import { action, defineApp } from '../src/index.ts'
import { createWorker } from '../src/worker.ts'

const input = {
  safeParse(body) {
    return typeof body?.title === 'string' && body.title.trim()
      ? { success: true, data: body.title.trim() }
      : { success: false }
  },
}

export const app = defineApp({
  name: 'books',
  scope: 'user',
  schema: 'CREATE TABLE books (title TEXT NOT NULL)',
  migrations: [
    "ALTER TABLE books ADD COLUMN author TEXT DEFAULT 'unknown'",
    "INSERT INTO books(title, author) VALUES ('Seed', 'Author')",
  ],
  actions: {
    addBook: action({
      input,
      mcp: { description: 'Add a title', example: { title: 'Book' } },
      run({ db, user, caller }, title) {
        return db.transaction(() => {
          db.query('INSERT INTO books(title) VALUES (?)', title)
          if (title === 'rollback') throw new Error('confidential')
          return {
            user, caller,
            books: db.query('SELECT title, author FROM books ORDER BY rowid').toArray(),
          }
        })
      },
    }),
    ownerOnly: action({
      input,
      roles: ['owner'],
      mcp: { description: 'Owner only', example: { title: 'Book' } },
      run: () => ({ ok: true }),
    }),
    count: action({
      input: { safeParse: () => ({ success: true, data: null }) },
      run({ db }) {
        return db.query('SELECT COUNT(*) AS count FROM books').one()
      },
    }),
  },
})

const { worker, AppDO } = createWorker(app)
export { worker as default, AppDO }
