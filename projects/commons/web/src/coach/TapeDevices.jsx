import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { registerPageAgent } from '@/components/ui/agent';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { decideTapeEnrollment, getTapeDevices, getTapeEnrollment, revokeTapeDevice } from './coachApi';

const platforms = { windows: 'Windows', darwin: 'macOS', linux: 'Linux' };
const outcomes = {
  approved: 'Approved. Return to Tape Client.',
  active: 'This PC is connected.',
  denied: 'Connection denied.',
  revoked: 'Access revoked.',
  expired: 'Request expired. Start again in Tape Client.',
};

export function TapeConnect({ token, signInHref }) {
  const [params] = useSearchParams();
  const id = params.get('enrollment');
  const [pc, setPc] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => registerPageAgent(), []);
  useEffect(() => {
    if (!token || !id) return;
    let current = true;
    getTapeEnrollment(token, id).then(
      data => { if (current) setPc(data); },
      () => { if (current) setError('Request unavailable. Start again in Tape Client.'); },
    );
    return () => { current = false; };
  }, [token, id]);

  async function decide(action) {
    setBusy(true);
    setError('');
    try {
      const result = await decideTapeEnrollment(token, id, action);
      setPc({ ...pc, state: result.state });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mx-auto max-w-md px-5">
      <h1 className="font-serif text-2xl">Connect a PC to Tape</h1>
      {!id ? <p>Start in Tape Client on your PC.</p> : !token ? (
        <Link className="text-primary underline" to={signInHref}>Sign in with Cozy Commons</Link>
      ) : pc?.state === 'pending' ? (
        <>
          <p className="break-words"><strong>{pc.name}</strong> · {platforms[pc.platform]}</p>
          <p>This PC can upload replays to your Tape library. New uploads start private until you share them. Approve only if this code matches Tape Client.</p>
          <code className="rounded-md bg-muted p-3 text-center text-xl tracking-widest" data-agent-secret="">{pc.user_code}</code>
          <div className="flex flex-wrap gap-3">
            <Button size="lg" disabled={busy} data-agent-confirm="Allow replay uploads" onClick={() => decide('approve')}>Approve</Button>
            <Button size="lg" variant="outline" disabled={busy} data-agent-confirm="Deny this connection" onClick={() => decide('deny')}>Deny</Button>
          </div>
        </>
      ) : (
        <p role="status">{pc ? outcomes[pc.state] : !error && 'Loading request…'}</p>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </Card>
  );
}

export function ConnectedPCs({ token }) {
  const [devices, setDevices] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const headingRef = useRef(null);
  const cancelBtnRef = useRef(null);
  const revokeBtnRefs = useRef({});
  const prevConfirmRef = useRef(null);
  useEffect(() => {
    let current = true;
    getTapeDevices(token).then(
      data => { if (current) setDevices(data.devices || []); },
      () => { if (current) setError('Could not load connected PCs.'); },
    );
    return () => { current = false; };
  }, [token]);

  useEffect(() => {
    const prev = prevConfirmRef.current;
    prevConfirmRef.current = confirm;
    if (confirm) {
      cancelBtnRef.current?.focus();
    } else if (prev) {
      const btn = revokeBtnRefs.current[prev];
      if (btn && btn.isConnected) btn.focus();
      else headingRef.current?.focus();
    }
  }, [confirm]);

  async function revoke(id) {
    setBusy(true);
    setError('');
    try {
      await revokeTapeDevice(token, id);
      setDevices(list => list.filter(pc => pc.id !== id));
      setConfirm(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mt-5 px-5">
      <h2 ref={headingRef} tabIndex={-1} className="font-serif text-xl">Connected PCs</h2>
      {!devices && !error && <p role="status">Loading PCs…</p>}
      {devices?.length === 0 && <p role="status">No connected PCs. Open Tools in Tape Client to connect.</p>}
      {devices?.map(pc => (
        <div className="flex flex-wrap items-center justify-between gap-3" key={pc.id}>
          <div className="min-w-0 break-words">
            <strong>{pc.name}</strong> · {platforms[pc.platform]}
            <p className="text-sm text-muted-foreground">{pc.last_seen_at ? `Last seen ${new Date(pc.last_seen_at).toLocaleString()}` : 'No uploads yet'}</p>
          </div>
          {confirm === pc.id ? (
            <div className="flex flex-wrap gap-2">
              <Button ref={cancelBtnRef} size="lg" variant="outline" disabled={busy} onClick={() => setConfirm(null)}>Cancel</Button>
              <Button size="lg" variant="destructive" disabled={busy} data-agent-confirm="Stop uploads from this PC" onClick={() => revoke(pc.id)}>Revoke access</Button>
            </div>
          ) : (
            <Button
              ref={(node) => { revokeBtnRefs.current[pc.id] = node; }}
              size="lg"
              variant="outline"
              disabled={busy}
              aria-label={`Revoke ${pc.name}`}
              onClick={() => setConfirm(pc.id)}
            >
              Revoke
            </Button>
          )}
        </div>
      ))}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </Card>
  );
}
