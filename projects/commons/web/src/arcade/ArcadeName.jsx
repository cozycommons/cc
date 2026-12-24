import {useState} from 'react';

export function otherName(realName, name) {
  return realName && realName !== name ? realName : null;
}

// `draft` holds what is typed, or null while it matches the saved name.
export default function ArcadeName({request, value, draft, onDraft, onSaved}) {
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  const typed = draft ?? value;

  async function save(event) {
    event.preventDefault();
    setSaving(true); setSaved(false); setError('');
    try {
      const next = await request('profile/name', 'PUT', {nickname: typed});
      onDraft(null); setSaved(true);
      onSaved(next);
    } catch (err) {setError(err.message);}
    finally {setSaving(false);}
  }

  return <form className="arcade-name" onSubmit={save}>
    <label>Arcade name
      <input type="text" maxLength={16} autoComplete="off" spellCheck="false" placeholder="Uses your Commons name"
        aria-describedby="arcade-name-note" aria-invalid={Boolean(error) || undefined}
        value={typed} onChange={event => {onDraft(event.target.value); setSaved(false); setError('');}} />
    </label>
    <button type="submit" disabled={saving || typed.trim() === value}>Save name</button>
    <p id="arcade-name-note" role={error ? 'alert' : saved ? 'status' : undefined}>
      {error || (saved ? 'Name saved' : 'Other players see this in every game. Nobody else can have the same one.')}
    </p>
  </form>;
}
