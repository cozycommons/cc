import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { WorkoutApp } from '../src/app';
import { workoutSchema, workoutIndexes, type WorkoutStorage } from '../src/storage';

export function harness(now = Date.parse('2026-12-04T18:00:00Z')) {
  const db = new DatabaseSync(':memory:');
  db.exec(workoutSchema);
  for (const index of workoutIndexes) db.exec(index);
  const storage: WorkoutStorage = {
    query<T>(statement: string, ...args: SQLInputValue[]) {
      return db.prepare(statement).all(...args) as T[];
    },
    transaction<T>(callback: () => T) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = callback();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const app = new WorkoutApp(storage, 'test-token', () => now);
  const request = (path: string, method = 'GET', body?: unknown, token = 'test-token') => app.fetch(new Request('https://workout.test' + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { db, storage, request, close: () => db.close() };
}
