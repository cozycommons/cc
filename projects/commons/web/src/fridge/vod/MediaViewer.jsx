import React, { useEffect, useRef, useState } from 'react';
import { commonsRequest } from '../../components/commonsIdentity.js';
import { downloadUrl, mediaKind, memberUrl, problem } from '../fridgeContent.js';
import { memberStateLabel } from '../LibraryFiles.jsx';

const READY = new Set(['filling', 'hot']);
const RETRY_MS = 5000;
const STALL_MS = 120_000;

export default function MediaViewer({ item, member, ticket, refresh }) {
  const [phase, setPhase] = useState('opening');
  const [src, setSrc] = useState('');
  const [downloadHref, setDownloadHref] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const lastProgress = useRef({ key: '', at: Date.now() });
  const kind = mediaKind(member.content_type);
  const ready = READY.has(member.state);

  useEffect(() => {
    lastProgress.current = { key: '', at: Date.now() };
    setAttempt(0);
    setPhase('opening');
    setError('');
    setSrc('');
    setDownloadHref('');
  }, [item.library_id, member.path]);

  useEffect(() => {
    const key = `${member.state}:${member.bytes_ready || 0}`;
    if (key !== lastProgress.current.key) {
      lastProgress.current = { key, at: Date.now() };
    }
  }, [member.state, member.bytes_ready]);

  useEffect(() => {
    if (phase !== 'opening') return undefined;
    let cancelled = false;
    (async () => {
      try {
        const shouldWarm = !ready && member.state === 'cold';
        const ticketPromise = ticket(item.library_id, { fresh: attempt > 0 });
        const warmPromise = shouldWarm
          ? commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/warm`, {
            method: 'POST',
            body: { paths: [member.path] },
          })
          : Promise.resolve(null);
        const [base, warmRes] = await Promise.all([ticketPromise, warmPromise]);
        const url = memberUrl(base, member.path);
        const dl = downloadUrl(base, member.path);
        if (cancelled) return;
        if (!url) {
          setPhase('failed');
          setError('This file has a path the browser cannot open safely.');
          return;
        }
        setSrc(url);
        setDownloadHref(dl || url);
        const warmedItem = Array.isArray(warmRes?.items)
          ? warmRes.items.find((entry) => entry?.path === member.path)
          : null;
        const readyNow = ready || Boolean(warmedItem && READY.has(warmedItem.state));
        if (shouldWarm) refresh();
        if (!cancelled) setPhase(readyNow ? 'playing' : 'thawing');
      } catch (err) {
        if (!cancelled) {
          setPhase('failed');
          setError(problem(err));
        }
      }
    })();
    return () => { cancelled = true; };
  }, [phase, attempt, item.library_id, member.path, member.state, ready, ticket, refresh]);

  useEffect(() => {
    if (phase !== 'thawing' && phase !== 'reconnecting') return undefined;
    const timer = setTimeout(() => {
      if (phase === 'thawing' && Date.now() - lastProgress.current.at >= STALL_MS) {
        setPhase('failed');
        setError('This file is taking too long to thaw. Check that a machine holding your Drive is online.');
        return;
      }
      refresh();
      setAttempt((value) => value + 1);
      if (phase === 'reconnecting') setPhase('opening');
    }, RETRY_MS);
    return () => clearTimeout(timer);
  }, [phase, attempt, refresh]);

  useEffect(() => {
    if (phase === 'thawing' && ready) setPhase('playing');
  }, [phase, ready]);

  const mediaKey = `${member.path}#${attempt}`;
  const onError = () => setPhase('reconnecting');

  return (
    <section className="cc-fridge-player" aria-label="Player">
      <h3 className="cc-fridge-subheading cc-fridge-path">{member.path}</h3>
      {phase === 'opening' && <p role="status" className="cc-account-muted">Opening…</p>}
      {phase === 'thawing' && (
        <p role="status" className="cc-account-muted">
          Thawing from your freezer: {memberStateLabel(member)}. Retrying every few seconds.
        </p>
      )}
      {phase === 'reconnecting' && (
        <p role="status" className="cc-account-muted">Reconnecting… Retrying every few seconds.</p>
      )}
      {phase === 'failed' && <p role="alert" className="cc-notice cc-notice--error">{error}</p>}
      {phase === 'playing' && src && (
        kind === 'audio' ? <audio key={mediaKey} src={src} onError={onError} controls preload="metadata" data-testid="fridge-audio" />
          : kind === 'image' ? <img key={mediaKey} src={src} onError={onError} alt={member.path} data-testid="fridge-image" />
            : kind === 'pdf' ? <iframe key={mediaKey} src={src} title={member.path} className="cc-fridge-pdf" data-testid="fridge-pdf" />
              : <p><a href={downloadHref || src} target="_blank" rel="noopener noreferrer">Download {member.path}</a></p>
      )}
    </section>
  );
}
