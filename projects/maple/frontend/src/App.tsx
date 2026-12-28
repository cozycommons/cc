import { Button } from '@ui-sdk/react/button';
import { Field, FieldLabel } from '@ui-sdk/react/field';
import { Input } from '@ui-sdk/react/input';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  createToken, deleteToken, loadTraining, replaceToken, revokeToken, signOut, whoami, type NewToken, type Token, type Training,
} from './api.ts';

const shown = 10;
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const rate = (value: number | null) => value === null ? '–' : compact.format(value);
const day = (value: string) =>
  new Date(`${value.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const messageOf = (error: unknown) => error instanceof Error ? error.message : 'The request failed. Try again.';

function duration(seconds: number) {
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

type Row = { key: string; cells: ReactNode[] };

function Table({ title, columns, rows }: { title: string; columns: string[]; rows: Row[] }) {
  const [all, setAll] = useState(false);
  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      <div className="card">
        <table>
          <thead><tr>{columns.map((name) => <th key={name} scope="col">{name}</th>)}</tr></thead>
          <tbody>
            {rows.slice(0, all ? rows.length : shown).map(({ key, cells }) => (
              <tr key={key}>{cells.map((cell, index) => index
                ? <td key={columns[index]}>{cell}</td> : <th key={columns[index]} scope="row">{cell}</th>)}</tr>
            ))}
          </tbody>
        </table>
        {!all && rows.length > shown && <Button className="more" onClick={() => setAll(true)}>Show {rows.length - shown} more</Button>}
      </div>
    </section>
  );
}

function Tokens({ user, tokens, reload }: { user: string; tokens: Token[]; reload: () => Promise<void> }) {
  const [label, setLabel] = useState('');
  const [issued, setIssued] = useState<NewToken | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  async function change(action: () => Promise<unknown>) {
    setError('');
    try {
      await action();
      await reload();
    } catch (cause) {
      setError(messageOf(cause));
    }
  }
  const issue = (made: Promise<NewToken>) => change(async () => {
    setIssued(await made);
    setCopied(false);
    setLabel('');
  });
  const ask = (text: string, action: () => Promise<unknown>) => window.confirm(text) ? change(action) : undefined;
  /** An agent's press was already confirmed through data-agent-confirm. */
  const confirmed = (text: string, agent: boolean, action: () => Promise<unknown>) => agent ? change(action) : ask(text, action);

  return (
    <section aria-labelledby="tokens">
      <h2 id="tokens">Shipper tokens</h2>
      <div className="card">
        {issued && (
          <div className="issued" role="status">
            <Field data-agent-secret>
              <FieldLabel>Token for {issued.label}, shown only once</FieldLabel>
              <Input readOnly value={issued.token} onFocus={(event) => event.currentTarget.select()} />
            </Field>
            <Button onClick={async () => {
              try {
                await navigator.clipboard.writeText(issued.token);
                setCopied(true);
              } catch {
                setError('Could not copy. Select the token and copy it.');
              }
            }}>{copied ? 'Copied' : 'Copy token'}</Button>
          </div>
        )}
        {tokens.length > 0 && (
          <ul>
            {tokens.map(({ id, label: name, token_prefix, created_at, revoked_at }) => {
              const texts = {
                replace: `Replace the token for ${name}? The old one stops working.`,
                revoke: `Revoke the token for ${name}? Its runs stay.`,
                delete: `Delete ${name} and every run it sent? This cannot be undone.`,
              };
              return (
                <li key={id}>
                  <div className="who">
                    <b>{name}</b>{revoked_at && <span className="badge">Revoked</span>}
                    <span className="muted"><code>{token_prefix}…</code> from {day(created_at)}</span>
                  </div>
                  <div className="actions">
                    <Button aria-label={`Replace token for ${name}`} data-agent-confirm={texts.replace}
                      onClick={(_, { source }) => confirmed(texts.replace, source === 'agent', () => issue(replaceToken(user, id)))}>Replace</Button>
                    {!revoked_at && <Button aria-label={`Revoke token for ${name}`} data-agent-confirm={texts.revoke}
                      onClick={(_, { source }) => confirmed(texts.revoke, source === 'agent', () => revokeToken(user, id))}>Revoke</Button>}
                    <Button className="danger" aria-label={`Delete ${name} and its runs`} data-agent-confirm={texts.delete}
                      onClick={(_, { source }) => confirmed(texts.delete, source === 'agent', () => deleteToken(user, id))}>Delete</Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <form onSubmit={(event) => event.preventDefault()}>
          <Field>
            <FieldLabel>Computer name</FieldLabel>
            <Input value={label} onValueChange={setLabel} maxLength={80} autoComplete="off" />
          </Field>
          <Button type="submit" className="primary" onClick={() => issue(createToken(user, label))}>Create token</Button>
        </form>
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  );
}

function Dashboard({ user }: { user: string }) {
  const [data, setData] = useState<Training | null>(null);
  const [error, setError] = useState('');
  const reload = useCallback(async () => {
    try {
      setData(await loadTraining(user));
      setError('');
    } catch (cause) {
      setError(messageOf(cause));
    }
  }, [user]);
  useEffect(() => { void reload(); }, [reload]);

  return (
    <>
      {error && <div className="card notice" role="alert"><p>{error}</p><Button onClick={reload}>Retry</Button></div>}
      {!data && !error && <div className="card skeleton" role="status" aria-label="Loading your training" />}
      {data && (
        <>
          {data.runs.length > 0 ? (
            <>
              <Table title="Best maps" columns={['Map', 'Best EXP/hr', 'Average EXP/hr', 'Time']} rows={data.maps.map((each) => ({
                key: each.map, cells: [each.map, rate(each.best_exp_per_hour), rate(each.avg_exp_per_hour), duration(each.total_seconds)],
              }))} />
              <Table title="Recent runs" columns={['Map', 'Date', 'Level', 'EXP/hr', 'Net mesos/hr', 'Time']} rows={data.runs.map((run, index) => ({
                key: `${index}:${run.run_id}`, cells: [run.map, day(run.date), run.level ?? '–', rate(run.exp_per_hour), rate(run.net_per_hour), duration(run.seconds)],
              }))} />
            </>
          ) : (
            <section className="card empty">
              <h2>No runs yet</h2>
              <p>Create a token below, then <a href="https://github.com/cozycommons/cc/tree/main/projects/maple-shipper#readme">set up the shipper</a>.</p>
            </section>
          )}
          <Tokens user={user} tokens={data.tokens} reload={reload} />
        </>
      )}
    </>
  );
}

export function App() {
  const [user, setUser] = useState<string | null>();
  const [error, setError] = useState('');
  useEffect(() => {
    whoami().then(setUser, (cause) => setError(messageOf(cause)));
  }, []);

  return (
    <div className="page">
      <header>
        <h1>Maple</h1>
        {user && <Button onClick={() => signOut().catch((cause) => setError(messageOf(cause)))}>Sign out</Button>}
      </header>
      <main>
        {error && <p role="alert">{error}</p>}
        {user && <Dashboard key={user} user={user} />}
        {user === null && (
          <section className="card empty">
            <h2>See your EXP per hour on every map</h2>
            <a className="primary" href="/_commons/login">Sign in</a>
          </section>
        )}
      </main>
    </div>
  );
}
