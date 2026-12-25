import React, {useMemo, useState} from 'react';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {Field, FieldLabel} from '@/components/ui/field';
import {Select, SelectContent, SelectItem, SelectTrigger, SelectValue} from '@/components/ui/select';

function cleanWords(text) {
  return text
    .toLowerCase()
    .replace(/\b(?:v|ver|version|rev|r|b|beta|alpha|build|patch|update|fix|hotfix)\s*\d+(?:[._-]\d+)*[a-z]?\b/g, ' ')
    .replace(/\b\d+(?:[._-]\d+)+[a-z]?\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function nameWords(name) {
  const plain = String(name || '');
  const stripped = cleanWords(plain.replace(/\([^)]*\)|\[[^\]]*\]/g, ' '));
  return stripped.length > 0 ? stripped : cleanWords(plain);
}

function nameSimilarity(left, right) {
  const wordsA = nameWords(left);
  const wordsB = nameWords(right);
  if (!wordsA.length || !wordsB.length) return 0;
  if (wordsA.join(' ') === wordsB.join(' ')) return 1;
  const setA = new Set(wordsA);
  const setB = new Set(wordsB);
  let shared = 0;
  for (const word of setA) if (setB.has(word)) shared += 1;
  const union = setA.size + setB.size - shared;
  return union ? shared / union : 0;
}

export function rankCarryOverSources(target, games) {
  return (games || [])
    .filter(other => other.id !== target.id && other.platform === target.platform && Boolean(other.saved_at))
    .map(other => {
      const sameCode = Boolean(target.cartridge_code && other.cartridge_code && target.cartridge_code === other.cartridge_code);
      const similarity = nameSimilarity(target.name, other.name);
      const score = (sameCode ? 1 : 0) + (similarity >= 0.5 ? 2 * similarity : 0);
      return {...other, likely: similarity >= 0.5, _score: score};
    })
    .sort((left, right) => right._score - left._score
      || (Date.parse(right.saved_at || 0) - Date.parse(left.saved_at || 0))
      || left.name.localeCompare(right.name))
    .map(({_score, ...other}) => other);
}

export default function SaveCarryOver({game, games, request, onCopied, defaultOpen = false, onDismiss}) {
  const candidates = useMemo(() => rankCarryOverSources(game, games), [game, games]);
  const [open, setOpen] = useState(defaultOpen);
  const [pickedId, setPickedId] = useState(() => (candidates[0] ? String(candidates[0].id) : ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  if (candidates.length === 0) return null;

  const chosenId = candidates.some(candidate => String(candidate.id) === pickedId) ? pickedId : String(candidates[0].id);
  const items = candidates.map(candidate => ({value: String(candidate.id), label: candidate.name}));

  async function copy() {
    const chosen = candidates.find(candidate => String(candidate.id) === chosenId);
    if (!chosen) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const reply = await (await request(`/games/${game.id}/saves/carry-over`, {
        method: 'POST',
        json: {from_game_id: chosen.id, current_save_id: game.current_save_id ?? 0},
      })).json();
      const message = !reply.current
        ? `${game.name} got a newer save while you were here, so that one is still current. The save from ${chosen.name} is in its history.`
        : reply.copied === false ? `${game.name} now uses the same save as ${chosen.name}.`
        : `Copied the current save from ${chosen.name}. Your devices load it next.`;
      setOpen(false);
      setNotice(message);
      await onCopied(message);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  function cancel() {
    setError('');
    setOpen(false);
    onDismiss?.();
  }

  if (!open) {
    return <div className="saves-carry">
      <Button size="sm" variant="outline" aria-expanded={false}
        aria-label={`Continue ${game.name} from another game's save`}
        onClick={() => {setNotice(''); setError(''); setOpen(true);}}>
        Continue from another game&apos;s save
      </Button>
      {notice && <p role="status" aria-live="polite">{notice}</p>}
    </div>;
  }

  return <div className="saves-carry">
    <div className="saves-carry-panel">
      {defaultOpen && <p><b>{candidates[0].likely ? `Continue ${game.name} from ${candidates[0].name}?` : `Continue ${game.name} from another game's save`}</b></p>}
      <Field className="saves-carry-field">
        <FieldLabel>Copy current save from</FieldLabel>
        <Select items={items} value={chosenId} onValueChange={value => setPickedId(value ?? '')} disabled={busy}>
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="saves-carry-list">
            {candidates.map(candidate => <SelectItem key={candidate.id} value={String(candidate.id)} label={candidate.name}>
              <span>{candidate.name}</span>
              {candidate.likely && <Badge>Likely earlier version</Badge>}
            </SelectItem>)}
          </SelectContent>
        </Select>
      </Field>
      <p className="saves-carry-note">
        A save from an older version usually works, but check the hack&apos;s notes. Your old game&apos;s save is untouched.
        {game.saved_at ? ` ${game.name}'s current save stays in its history.` : ''}
      </p>
      <div className="saves-actions">
        <Button size="sm" variant="outline" disabled={busy || !chosenId} onClick={copy}>
          {busy ? 'Copying…' : 'Continue from this save'}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={cancel}>
          {defaultOpen ? 'Not now' : 'Cancel'}
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  </div>;
}
