import { action, defineApp } from "@cozy/app";
import { z } from "zod";

export default defineApp({
  name: "__SLUG__",
  scope: "__SCOPE__",
  schema: `
    CREATE TABLE IF NOT EXISTS counter (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      count INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO counter VALUES (1, 0);
  `,
  actions: {
    readCount: action({
      input: z.strictObject({}),
      mcp: { description: "Read the current count." },
      run({ db }) {
        return db.query<{ count: number }>("SELECT count FROM counter WHERE id = 1").one();
      },
    }),
    increment: action({
      input: z.strictObject({ amount: z.number().int().min(1).max(100) }),
      mcp: { description: "Increase the count by the requested amount.", example: { amount: 1 } },
      run({ db }, { amount }) {
        return db.query<{ count: number }>(
          "UPDATE counter SET count = count + ? WHERE id = 1 RETURNING count",
          amount,
        ).one();
      },
    }),
  },
});
