import React from 'react';
import { Button } from '@/components/ui/button';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { request } from './api';
import Disclosure from './Disclosure';

export default function YouTubeImport({ set, disabled, onUpdate }) {
  const [url, setUrl] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState('');
  const job = set.youtube_import;

  async function submit(event) {
    event.preventDefault();
    setSubmitting(true); setError('');
    try {
      onUpdate(await request(`/${set.id}/youtube`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: url.trim() }),
      }));
      setUrl('');
    } catch (failure) { setError(failure.message); }
    finally { setSubmitting(false); }
  }

  return <div className="cs-youtube">
    <form onSubmit={submit}>
      <Field name="youtube-url" disabled={disabled || submitting}>
      <FieldLabel>Or add from YouTube</FieldLabel>
      <div className="cs-youtube-fields">
        <Input className="min-h-11" type="url" placeholder="https://youtu.be/…" value={url} maxLength={2048}
          disabled={disabled || submitting} onValueChange={setUrl} required />
        <Button type="submit" size="lg" variant="outline" disabled={disabled || submitting || !url.trim()}>{submitting ? 'Adding…' : 'Add video'}</Button>
      </div>
      </Field>
    </form>
    {!error && job?.state === 'failed' && set.clips?.length > 0 ? <Disclosure className="cs-meta" label="Previous YouTube import failed">
      <p>{job.error}</p>
      <Button variant="outline" disabled={disabled || submitting} onClick={() => setUrl(job.url)}>Use link again</Button>
    </Disclosure> : (error || job?.state === 'failed') && <div role="alert" className="cs-error">
      {error || job.error}
      {!error && <Button variant="outline" disabled={disabled || submitting} onClick={() => { setUrl(job.url); setError(''); }}>Use link again</Button>}
    </div>}
  </div>;
}
