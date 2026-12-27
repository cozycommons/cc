import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { eventDate, possibleDuplicates } from './setDetails';

const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const timezones = [...new Set([deviceZone, 'UTC', ...(Intl.supportedValuesOf?.('timeZone') || [])])]
  .map((value) => ({ value, label: value.replaceAll('_', ' ') }));

export default function CreateSet({ sets, structured, busy, onCreate, onChoose, onBack }) {
  const [fields, setFields] = React.useState({ name: '', artist: '', venue: '', starts_at: '', ends_at: '', timezone: deviceZone });
  const [draft, setDraft] = React.useState(null);
  const [validation, setValidation] = React.useState('');
  const matches = draft ? possibleDuplicates(sets, draft) : [];
  const change = (name) => (value) => { setFields((previous) => ({ ...previous, [name]: value })); setValidation(''); };

  function submit(event) {
    event.preventDefault();
    if (structured && fields.ends_at <= fields.starts_at) { setValidation('End must be after start.'); return; }
    const value = structured ? { name: fields.artist.trim(), artist: fields.artist.trim(), venue: fields.venue.trim(), starts_at: fields.starts_at, ends_at: fields.ends_at, timezone: fields.timezone } : { name: fields.name.trim() };
    if (structured ? !value.artist || !value.venue : !value.name) { setValidation('Enter the set details.'); return; }
    if (possibleDuplicates(sets, value).length) setDraft(value);
    else onCreate(value);
  }

  return <section className="cs-create">
    <Button variant="ghost" className="cs-back" disabled={busy} onClick={onBack}><ArrowLeft aria-hidden="true" /> Sets</Button>
    <h1>New set</h1>
    {draft && matches.length ? <div className="cs-duplicate">
      <h2>Possible duplicate</h2>
      {matches.map((set) => <Button variant="outline" className="cs-duplicate-set" disabled={busy} key={set.id} onClick={() => onChoose(set)}>
        <strong>{set.artist || set.name}</strong><span>{[set.venue, eventDate(set)].filter(Boolean).join(', ')}</span><span>Open set →</span>
      </Button>)}
      <Button size="lg" disabled={busy} onClick={() => onCreate(draft)}>{busy ? 'Creating…' : 'Create a different set'}</Button>
      <Button variant="ghost" disabled={busy} onClick={() => setDraft(null)}>Edit details</Button>
    </div> : <form onSubmit={submit} className="cs-new-set">
      {structured ? <>
        <Field name="artist" disabled={busy}><FieldLabel>Artist</FieldLabel><Input autoFocus required maxLength={120} value={fields.artist} onValueChange={change('artist')} /></Field>
        <Field name="venue" disabled={busy}><FieldLabel>Venue</FieldLabel><Input required maxLength={160} placeholder="Venue and city" value={fields.venue} onValueChange={change('venue')} /></Field>
        <div className="cs-field-pair">
          <Field name="starts_at" disabled={busy}><FieldLabel>Start</FieldLabel><Input type="datetime-local" required value={fields.starts_at} onValueChange={change('starts_at')} /></Field>
          <Field name="ends_at" disabled={busy} invalid={!!validation}>
            <FieldLabel>End</FieldLabel><Input type="datetime-local" required min={fields.starts_at || undefined} value={fields.ends_at} onValueChange={change('ends_at')} />
            {validation && <FieldError match role="alert">{validation}</FieldError>}
          </Field>
        </div>
        <Field name="timezone" disabled={busy}>
          <FieldLabel>Time zone</FieldLabel>
          <Select items={timezones} value={fields.timezone} onValueChange={change('timezone')} disabled={busy}>
            <SelectTrigger className="min-h-11"><SelectValue /></SelectTrigger>
            <SelectContent className="max-h-[min(20rem,var(--available-height))]">
              {timezones.map(({ value, label }) => <SelectItem className="min-h-11" key={value} value={value}>{label}</SelectItem>)}
            </SelectContent>
          </Select>
        </Field>
      </> : <Field name="name" disabled={busy}><FieldLabel>Set name</FieldLabel><Input autoFocus required maxLength={120} value={fields.name} onValueChange={change('name')} /></Field>}
      {!structured && validation && <p role="alert" className="cs-error">{validation}</p>}
      <p className="cs-meta">Visible to signed-in members</p>
      <Button type="submit" size="lg" disabled={busy || !(structured ? fields.artist.trim() && fields.venue.trim() && fields.starts_at && fields.ends_at : fields.name.trim())}>{busy ? 'Creating…' : 'Create set'}</Button>
    </form>}
  </section>;
}
