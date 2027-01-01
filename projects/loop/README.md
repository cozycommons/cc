# Loop

Run `npm ci`, `npm test` and `npm run build` here with Node 22. These steps
don't require a database or API key. With both unset, `npm run dev` plays
the bundled films in offline mode.

To persist feed activity, set `DATABASE_URL` in your shell to a dedicated local
PostgreSQL database. Run `npm run seed` to create the Loop tables and load
the bundled film library, then `npm run dev`. The Vite development server
also handles `/api/feed`; serving just `dist/` won't run the API.

For new films, set `OPENAI_API_KEY` in the server environment before starting
Vite. Generation can incur API charges. Keep both variables out of client
code and version control.
