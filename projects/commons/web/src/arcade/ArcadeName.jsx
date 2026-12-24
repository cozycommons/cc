import {useState} from 'react';

export function otherName(realName, name) {
  return realName && realName !== name ? realName : null;
}

export default function ArcadeName({request, value, onSaved}) {
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  async function save(event) {
    event.preventDefault();
    setSaving(true); setSaved(false); setError('');
    try {
      const next = await request('profile/name', 'PUT', {nickname: draft});
      setDraft(next.nickname); setSaved(true);
      onSaved(next);
    } catch (err) {setError(err.message);}
    finally {setSaving(false);}
  }

  return <form className="arcade-name" onSubmit={save}>
    <label>Arcade name
      <input type="text" maxLength={16} autoComplete="off" spellCheck="false" placeholder="Uses your Commons name"
        aria-describedby="arcade-name-note" aria-invalid={Boolean(error) || undefined}
        value={draft} onChange={event => {setDraft(event.target.value); setSaved(false); setError('');}} />
    </label>
    <button type="submit" disabled={saving || draft.trim() === value}>Save name</button>
    <p id="arcade-name-note" role={error ? 'alert' : saved ? 'status' : undefined}>
      {error || (saved ? 'Name saved' : 'Other players see this in every game. Nobody else can have the same one.')}
    </p>
  </form>;
}
