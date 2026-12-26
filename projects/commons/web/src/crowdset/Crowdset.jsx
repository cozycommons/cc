import React from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Plus, Search, Music2, Download } from 'lucide-react';
import { returnHere } from '../auth/googleSignIn.js';
import { endpoint, request, getLimits } from './api';
import { uploadRecording } from './uploads';
import MixTimeline, { recordingColor } from './MixTimeline';
import CreateSet from './CreateSet';
import YouTubeImport from './YouTubeImport';
import ProcessingStatus from './ProcessingStatus';
import ProcessingDetails from './ProcessingDetails';
import CompositionPlayer from './CompositionPlayer';
import { readPlayerPreferences, savePlayerPreferences } from './playerPreferences';
import { useScrubPreviews } from './ScrubPreview';
import { eventDate, eventRange, matchesSearch } from './setDetails';
import SiteHeader from '../components/SiteHeader.jsx';
import { CrowdsetIcon } from '../projects/ProjectIcons.jsx';
import { AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { registerPageAgent } from '@/components/ui/agent';
import '@/design/commons-theme.css';
import Disclosure from './Disclosure';
import './crowdset.css';

export function time(seconds) {
  const value = Math.max(0, seconds || 0);
  return `${Math.floor(value / 60)}:${(value % 60).toFixed(1).padStart(4, '0')}`;
}
const accept = '.wav,.mp3,.m4a,.mp4,.mov,.aac,.flac,.ogg,.webm';
const isBusy = (set) => ['processing', 'uploading', 'importing'].includes(set?.status);
const legacyLimits = { recordings: 8, file_bytes: 512 * 1024 ** 2, recording_seconds: 1200, resumable_uploads: false };

export default function Crowdset() {
  React.useEffect(() => registerPageAgent(), []);
  const [sets, setSets] = React.useState([]);
  const { slug } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const selected = slug ? sets.find((item) => item.slug === slug || item.id === slug) : null;
  const previews = useScrubPreviews(selected || {});
  const [theater, setTheater] = React.useState(() => readPlayerPreferences().theater);
  React.useEffect(() => { savePlayerPreferences({ theater }); }, [theater]);
  const [creating, setCreating] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [failedFiles, setFailedFiles] = React.useState([]);
  const [busy, setBusy] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const [statusError, setStatusError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [available, setAvailable] = React.useState(false);
  const [needsSignIn, setNeedsSignIn] = React.useState(false);
  const [limits, setLimits] = React.useState(legacyLimits);
  const player = React.useRef(null);
  const unusedPanel = React.useRef(null);
  const reloadGeneration = React.useRef(0);
  const authUser = React.useRef(null);
  const [currentTime, setCurrentTime] = React.useState(0);
  const local = ['localhost', '127.0.0.1'].includes(window.location.hostname);

  const choose = React.useCallback((value) => {
    navigate(value ? `/crowdset/${value.slug || value.id}` : '/crowdset');
    setStatusError('');
    setCreating(false);
    setFailedFiles([]);
    setError('');
    setCurrentTime(0);
  }, [navigate]);
  const update = React.useCallback((value) => {
    setSets((previous) => [value, ...previous.filter((item) => item.id !== value.id)]);
  }, []);

  const reload = React.useCallback(async ({ background = false } = {}) => {
    const generation = ++reloadGeneration.current;
    if (!background) { setLoading(true); setError(''); }
    try {
      const values = await request();
      const activeLimits = await getLimits().catch(() => null);
      if (generation !== reloadGeneration.current) return;
      if (activeLimits?.recordings) setLimits(activeLimits);
      setSets(values);
      setAvailable(true);
      setNeedsSignIn(false);
      setStatusError('');
    } catch (failure) {
      if (generation !== reloadGeneration.current) return;
      if (background && failure.status !== 401 && failure.status !== 403) {
        setStatusError(`${failure.message}. Couldn’t refresh set details; playback is unchanged.`);
        return;
      }
      setAvailable(false);
      setNeedsSignIn(failure.status === 401);
      setError(failure.status === 401 ? '' : local ? `${failure.message}. Start the local Crowdset API, then reconnect.` : failure.message);
    } finally { if (generation === reloadGeneration.current) setLoading(false); }
  }, [local]);

  React.useEffect(() => { reload(); }, [reload]);
  React.useEffect(() => {
    if (local) return;
    let subscription;
    let stopped = false;
    let timer;
    import('../supabase').then(({ getClient }) => {
      if (stopped) return;
      subscription = getClient().auth.onAuthStateChange((event, session) => {
        const user = session?.user?.id || null;
        if (event === 'INITIAL_SESSION') { authUser.current = user; return; }
        if (event === 'SIGNED_OUT') {
          ++reloadGeneration.current;
          clearTimeout(timer);
          authUser.current = null;
          fetch('/crowdset/session', { method: 'DELETE' });
          setSets([]); setAvailable(false); setNeedsSignIn(true); setLoading(false);
        } else if (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN') {
          const background = user !== null && user === authUser.current;
          authUser.current = user;
          if (!background) { ++reloadGeneration.current; setSets([]); setLoading(true); }
          clearTimeout(timer);
          timer = setTimeout(() => reload({ background }), 0);
        }
      }).data.subscription;
    });
    return () => { stopped = true; clearTimeout(timer); subscription?.unsubscribe(); };
  }, [local, reload]);
  React.useEffect(() => {
    if (selected?.slug && slug === selected.id) navigate(`/crowdset/${selected.slug}${location.hash}`, { replace: true });
  }, [selected?.slug, selected?.id, slug, navigate, location.hash]);
  const selectedName = selected?.name;
  React.useEffect(() => {
    document.title = selectedName ? `${selectedName} · Crowdset` : 'Crowdset';
    return () => { document.title = 'Cozy Commons'; };
  }, [selectedName]);
  React.useEffect(() => { setCurrentTime(0); setCreating(false); setFailedFiles([]); setNotice(''); }, [slug]);
  const selectedId = selected?.id;
  const selectedStatus = selected?.status;
  React.useEffect(() => {
    if (!selectedId || !['processing', 'uploading', 'queued', 'importing'].includes(selectedStatus)) return;
    let stopped = false;
    let timer;
    const poll = async () => {
      try {
        const value = await request(`/${selectedId}`);
        if (!stopped) { update(value); setStatusError(''); }
      } catch (failure) {
        if (!stopped) setStatusError(`${failure.message}. Retrying status…`);
      }
      if (!stopped) timer = setTimeout(poll, 1500);
    };
    timer = setTimeout(poll, 1000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [selectedId, selectedStatus, update]);

  async function action(callback) {
    setBusy(true); setError(''); setNotice('');
    try { await callback(); } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }
  async function upload(files) {
    const id = selected.id;
    if (!files.length) return;
    setFailedFiles(files);
    await action(async () => {
      const batch = files.length > 1 ? await request(`/${id}/batches`, { method: 'POST' }) : null;
      const failures = [];
      let duplicates = 0;
      try {
        for (let index = 0; index < files.length; index += 1) {
          const file = files[index];
          setNotice(`Uploading ${file.name} (${index + 1}/${files.length})…`);
          try {
            if (file.size > limits.file_bytes) throw new Error(`Exceeds ${Math.round(limits.file_bytes / 1024 ** 2)} MiB.`);
            const saved = await uploadRecording(id, file, { batchId: batch?.id, limits,
              onProgress: (uploaded, total) => setNotice(uploaded >= total
                ? `Saving ${file.name} to storage (${index + 1}/${files.length})…`
                : `Uploading ${file.name} (${index + 1}/${files.length}) · ${Math.floor(uploaded / total * 100)}%…`),
            });
            if (saved.duplicate_clip_id) duplicates += 1;
            update(saved);
            setFailedFiles((previous) => previous.filter((pending) => pending !== file));
          } catch (failure) { failures.push(`${file.name}: ${failure.message}`); }
        }
      } finally {
        setNotice('');
        if (batch) {
          try { update(await request(`/${id}/batches/${batch.id}/finish`, { method: 'POST' })); }
          catch (failure) { failures.push(`Could not finish the upload batch: ${failure.message}. Added files are retained; reconnect to check their status.`); }
        }
      }
      if (duplicates) setNotice(`${duplicates} ${duplicates === 1 ? 'duplicate skipped' : 'duplicates skipped'} — already in this set.`);
      if (failures.length) throw new Error(`Some uploads failed. ${failures.join(' ')} Retry these files; successful uploads are retained.`);
    });
  }
  const locked = busy || isBusy(selected);
  const recordings = selected?.clips || [];
  const ordinary = recordings.filter((clip) => clip.role !== 'reference');
  const used = new Set([...(selected?.timeline?.segments || []), ...(selected?.video_timeline?.segments || [])].map((segment) => segment.clip_id));
  const updating = ['queued', 'processing', 'uploading', 'importing'].includes(selected?.status);
  const outsideCut = (clip) => clip.id !== selected?.soundtrack_clip_id && !used.has(clip.id) && (!updating || !clip.included || ['unmatched', 'error'].includes(clip.alignment?.status));
  const unused = recordings.filter(outsideCut);
  const visibleSets = sets.filter((set) => matchesSearch(set, query));
  const contributors = new Set(recordings.map((clip) => clip.uploader).filter(Boolean)).size;

  async function createSet(value) {
    await action(async () => {
      const created = await request('', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
      update(created); choose(created); setQuery('');
    });
  }

  const renderClip = (clip) => <article id={`recording-${clip.id}`} key={clip.id} className="min-w-0 scroll-mt-5"><Card className="cs-recording gap-0 overflow-hidden py-0">
    <Original clip={clip} setId={selected.id} />
    <CardContent className="cs-recording-info grid gap-1.5 p-4"><h3 className="flex items-baseline gap-2"><span aria-hidden="true" className="cs-source-swatch" style={{ backgroundColor: recordingColor(clip.id, recordings) }} />{clip.name}</h3>
      <p className="cs-meta cs-uploader">{clip.uploader_name ? `Uploaded by ${clip.uploader_name}` : 'Unknown uploader'}</p>
      {clip.source_url && <p className="cs-meta"><a className="cs-link" href={clip.source_url} target="_blank" rel="noreferrer">YouTube source ↗</a></p>}
      <p className="cs-clip-status">{selected.soundtrack_clip_id === clip.id ? 'Official set audio' : used.has(clip.id) ? (clip.alignment?.match_method === 'timestamp' ? 'In current mix · timestamp estimate' : 'In current mix') : clip.role === 'reference' ? 'Original only' : !clip.included ? 'Not used in mix' : clip.alignment?.status === 'unmatched' ? (clip.alignment.reason || 'Couldn’t match this recording.') : clip.alignment?.status === 'matched' ? 'Matched · not selected' : clip.alignment?.status === 'error' ? 'Couldn’t use this recording. Try another file.' : updating ? 'Waiting for mix' : 'Not used in mix'}</p>
      <div className="cs-recording-actions"><a className={buttonVariants({ variant: 'link', className: 'px-0' })} href={endpoint(`/${selected.id}/clips/${clip.id}/media?download=true`)}>Download original</a>
        {selected.can_manage && clip.kind === 'video' && clip.role !== 'reference' && clip.included && <Button variant="outline" disabled={locked} onClick={() => action(async () => update(await request(`/${selected.id}/soundtrack`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clip_id: selected.soundtrack_clip_id === clip.id ? null : clip.id }) })))}>{selected.soundtrack_clip_id === clip.id ? 'Clear official audio' : 'Use as official set'}</Button>}
        {clip.can_delete && <Button variant="ghost" className="text-destructive" data-agent-confirm="Removes this clip from the set" disabled={locked} onClick={() => action(async () => update(await request(`/${selected.id}/clips/${clip.id}`, { method: 'DELETE' })))}>Remove</Button>}
      </div>
    </CardContent>
  </Card></article>;

  return <div className="commons-theme crowdset">
    <div className="cs-shell cs-header-surface">
      <SiteHeader product="Crowdset" to="/crowdset" icon={<CrowdsetIcon />} reloadHome={import.meta.env.BASE_URL === '/crowdset/'} productDisabled={busy}
        onProductClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
          event.preventDefault(); choose(null); setQuery('');
        }} />
    </div>
    <main className={`cs-shell ${theater && selected?.video_playable ? 'cs-theater' : ''}`} onPlayCapture={(event) => {
    const active = event.target;
    if (active.hasAttribute('data-playback-companion')) return;
    const group = active.closest('.cs-composition');
    event.currentTarget.querySelectorAll('video, audio').forEach((media) => {
      if (media !== active && (!group || !group.contains(media))) media.pause();
    });
  }}>
    {(error || statusError) && <div role="alert" className="cs-error">{error || statusError}</div>}
    {loading ? <div className="cs-loading" role="status"><span className="sr-only">Loading…</span><Skeleton aria-hidden="true" className={slug ? 'aspect-video w-full' : 'h-40 w-full'} /></div> : !available ? <section className="cs-sign-in"><h1>{needsSignIn ? 'Sign in' : 'Crowdset'}</h1>
      {needsSignIn ? <Button size="lg" disabled={busy} onClick={() => action(async () => { const { auth } = await import('../supabase'); await auth.signInWithGoogle(returnHere()); })}>{busy ? 'Connecting…' : 'Continue with Google'}</Button> : <Button size="lg" onClick={reload}>Reconnect</Button>}
    </section> : slug && !selected ? <section className="cs-sign-in"><h1>Set unavailable</h1><p>This link may be out of date, or you may not have access to this set.</p><Link className={buttonVariants({ variant: 'outline' })} to="/crowdset">Browse sets</Link></section> : creating ? <CreateSet sets={sets} structured={limits.event_metadata === true} busy={busy} onCreate={createSet} onChoose={choose} onBack={() => setCreating(false)} /> : !selected ? <>
      <div className="cs-title cs-catalog-title"><h1>Sets</h1><Button size="lg" onClick={() => { setCreating(true); setError(''); }}><Plus aria-hidden="true" /> New set</Button></div>
      <div className="cs-search"><Search size={18} aria-hidden="true" /><Input className="min-h-11 pl-10" type="search" aria-label="Find a set" placeholder="Artist, venue, or date" value={query} onValueChange={setQuery} /></div>
      <section aria-label="Sets" className="cs-set-list">
        {visibleSets.length ? visibleSets.map((item) => <Link className="cs-set" key={item.id} to={`/crowdset/${item.slug || item.id}`} onClick={() => setNotice('')}>
          <Card className="cs-set-card h-full gap-4">
            <CardHeader>
              <h2>{item.artist || item.name}</h2>
              {item.venue && <span>{item.venue}</span>}
              {eventDate(item) && <span className="cs-meta">{eventDate(item)}</span>}
              {item.visibility !== 'shared' && <Badge variant="outline" className="w-fit">Private</Badge>}
            </CardHeader>
            <CardFooter className="cs-set-footer mt-auto">
              <div><span>{item.clips.length} {item.clips.length === 1 ? 'clip' : 'clips'}</span>{item.timeline?.duration ? <span>{time(item.timeline.duration)}{item.video_playable ? '' : ' audio'}</span> : null}</div>
              <span>{item.video_playable ? 'Watch' : item.playable ? 'Listen' : ['processing', 'queued', 'uploading', 'importing'].includes(item.status) ? 'Processing' : item.clips.length ? 'Open' : 'Add clips'} <ArrowRight size={16} aria-hidden="true" /></span>
            </CardFooter>
          </Card>
        </Link>) : <p className="cs-empty-catalog">{query ? 'No sets found.' : 'No sets yet.'}</p>}
      </section>
    </> : <>
      <Button variant="ghost" className="cs-back" disabled={busy} onClick={() => { choose(null); reload(); }}><ArrowLeft aria-hidden="true" /> All sets</Button>
      <section className={`cs-mix ${selected.playable ? 'cs-mix-ready' : ''}`} aria-label="Compiled mix">
        {selected.playable ? <div className={selected.video_playable ? 'cs-video-surface' : 'cs-audio-surface'}>
          {selected.video_playable ? <CompositionPlayer key={`${selected.id}-${selected.mix_revision}`} set={selected} previews={previews} playerRef={player} theater={theater} onTheaterChange={setTheater} onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)} /> : <>
            <Music2 className="cs-audio-icon" size={40} strokeWidth={1} aria-hidden="true" />
            <audio ref={player} onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)} onLoadedMetadata={() => setCurrentTime(0)} key={`${selected.id}-${selected.mix_revision || 'legacy'}`} controls preload="metadata" src={endpoint(`/${selected.id}/audio?v=${selected.mix_revision || 'legacy'}`)} aria-label="Current mix" />
          </>}
        </div> : selected.status !== 'processing' && <div className="cs-empty-player"><Music2 size={30} strokeWidth={1.3} aria-hidden="true" /><p>{updating ? 'Getting your recordings ready' : recordings.length ? 'No mix yet.' : 'No clips yet.'}</p></div>}
        <div className="cs-detail-title"><h1>{selected.artist || selected.name}</h1>{selected.venue && <p>{selected.venue}</p>}{eventRange(selected) && <p className="cs-meta">{eventRange(selected)}</p>}{selected.visibility !== 'shared' && <Badge variant="outline" className="mt-2">Private</Badge>}</div>
        {selected.playable && selected.timeline && <MixTimeline set={selected} previews={previews} timeline={selected.video_playable ? selected.video_timeline : selected.timeline} video={selected.video_playable} clips={recordings} currentTime={currentTime} onSeek={(seconds) => { if (player.current) player.current.currentTime = seconds; setCurrentTime(seconds); }} />}
        {selected.playable && <div className="cs-downloads" aria-label="Downloads">
          {selected.video_playable && <a className={buttonVariants({ variant: 'outline' })} aria-label={selected.composition ? 'Download full set video' : 'Download video'} href={endpoint(`/${selected.id}/video?download=true&v=${selected.mix_revision}`)}><Download size={16} aria-hidden="true" /> {selected.composition ? 'Full set video' : 'Video'}</a>}
          <a className={buttonVariants({ variant: 'outline' })} aria-label="Download audio" href={endpoint(`/${selected.id}/audio?download=true&v=${selected.mix_revision || 'legacy'}`)}><Download size={16} aria-hidden="true" /> Audio</a>
        </div>}
        {selected.status === 'processing' && !busy ? <ProcessingStatus set={selected} /> : <p role="status">{busy ? notice || 'Saving…' : selected.status === 'importing' ? selected.youtube_import?.stage || 'Downloading from YouTube…' : selected.status === 'queued' ? 'Queued for processing. Your recordings are saved.' : selected.status === 'uploading' ? 'Uploading recordings…' : selected.status === 'failed' ? selected.error : selected.dirty ? 'Mix needs an update.' : ''}</p>}
        {selected.upload_notice && <p role="status">{selected.upload_notice}</p>}
        {!updating && (selected.status === 'failed' || selected.dirty || ordinary.some((clip) => clip.alignment?.status === 'unmatched') || (!selected.playable && ordinary.length > 0)) && <Button disabled={locked || !ordinary.some((clip) => clip.included)} onClick={() => action(async () => update(await request(`/${selected.id}/process`, { method: 'POST' })))}>{selected.status === 'failed' ? 'Retry' : selected.playable && !selected.dirty ? 'Retry matching' : 'Update mix'}</Button>}
        {!busy && failedFiles.length > 0 && <Button variant="outline" disabled={locked} onClick={() => upload(failedFiles)}>Retry {failedFiles.length} {failedFiles.length === 1 ? 'upload' : 'uploads'}</Button>}
      </section>
      {!busy && notice && <p role="status">{notice}</p>}
      <section aria-label="Recordings">
        <div className="cs-recording-heading"><h2>Clips <span>{recordings.length}{contributors > 0 ? ` · ${contributors} ${contributors === 1 ? 'contributor' : 'contributors'}` : ''}</span></h2>
          <label className={buttonVariants({ variant: recordings.length ? 'outline' : 'default', size: 'lg', className: 'cs-upload' })}><Plus aria-hidden="true" /> Add clips<input aria-label="Add clips" type="file" multiple accept={accept} disabled={locked || ordinary.length >= limits.recordings} onChange={(event) => { const files = Array.from(event.target.files || []); event.target.value = ''; upload(files); }} /></label>
        </div>
        <Disclosure className="cs-upload-limits" label="Upload limits"><p className="cs-limits">Up to {limits.recordings} clips · {limits.recording_seconds / 60} minutes and {Math.round(limits.file_bytes / 1024 ** 2)} MiB each · Video or audio</p>{limits.free_tier && <p className="cs-limits">{limits.original_bytes / 1e9} GB total storage across all sets.</p>}</Disclosure>
        {limits.youtube_imports && <YouTubeImport key={selected.id} set={selected} disabled={locked || ordinary.length >= limits.recordings} onUpdate={update} />}
        <div className="cs-recordings">{recordings.filter((clip) => !outsideCut(clip)).map(renderClip)}</div>
        {unused.length > 0 && <Disclosure className="cs-unused" key={`unused-${selected.id}`} panelRef={unusedPanel} hiddenUntilFound
          label={<span>Not in the set <span className="cs-meta">{unused.length}</span></span>} onOpenChange={(open) => {
            if (!open) unusedPanel.current?.querySelectorAll('video, audio').forEach((media) => media.pause());
          }}>
          <div className="cs-recordings">{unused.map(renderClip)}</div>
        </Disclosure>}
      </section>
      {selected.can_delete && <section className="cs-admin" aria-label="Admin controls"><h2>Admin controls</h2>
        <ProcessingDetails set={selected} />
        {selected.video_playable && selected.video_timeline?.segments.some((segment) => !selected.scrub_previews?.[segment.clip_id]) && <Button variant="outline" disabled={locked} onClick={() => action(async () => update(await request(`/${selected.id}/process`, { method: 'POST' })))}>Prepare video previews</Button>}
        <AlertDialog>
          <AlertDialogTrigger className="text-destructive" disabled={locked}>Delete set</AlertDialogTrigger>
          <AlertDialogBackdrop />
          <AlertDialogContent>
            <AlertDialogTitle>Delete {selected.name}?</AlertDialogTitle>
            <AlertDialogDescription>This deletes the set and its clips for everyone with access.</AlertDialogDescription>
            <div className="flex flex-wrap justify-end gap-3">
              <AlertDialogClose>Cancel</AlertDialogClose>
              <AlertDialogClose variant="destructive" value="confirm" disabled={locked} data-agent-confirm="Deletes the set and all of its clips"
                onClick={() => action(async () => { await request(`/${selected.id}`, { method: 'DELETE' }); choose(null); await reload(); })}>Confirm deletion</AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      </section>}
    </>}
    </main>
  </div>;
}

function Original({ clip, setId }) {
  const [failed, setFailed] = React.useState(false);
  const Media = clip.kind === 'video' ? 'video' : 'audio';
  return <div className={`cs-original ${clip.kind === 'video' ? '' : 'cs-original-audio'}`}>
    <Media controls playsInline preload="none" poster={clip.kind === 'video' ? endpoint(`/${setId}/clips/${clip.id}/thumbnail`) : undefined} src={endpoint(`/${setId}/clips/${clip.id}/media`)} aria-label={`Play ${clip.name}`} onError={() => setFailed(true)} />
    {failed && <p>Can’t play this format here. Download the original below.</p>}
  </div>;
}
