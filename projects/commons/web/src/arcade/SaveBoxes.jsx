import React, {useCallback, useEffect, useId, useMemo, useState} from 'react';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';
import {Field, FieldLabel} from '@/components/ui/field';
import {Input} from '@/components/ui/input';
import './save-boxes.css';

const MIN_GEN3_BYTES = 128 * 1024;
const PALETTE = [
  '#2d6a9f', '#2f7d4a', '#b86214', '#7b4b94', '#1f7a7a',
  '#a63f52', '#4c6b2d', '#3e5c9a', '#8c5a2b', '#566b7d',
];

function isReadableSave(save) {
  return Boolean(save && save.save_count != null && !save.info?.blank && (save.bytes ?? 0) >= MIN_GEN3_BYTES);
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function cleanQuery(raw) {
  return normalizeText(raw)
    .replace(/^(?:where(?:'s|\s+is)(?:\s+my)?|find(?:\s+my)?)\s+/, '')
    .replace(/[?!.]+$/, '')
    .trim();
}

function locationText(mon) {
  if (mon.box == null) return `Party, slot ${mon.slot}`;
  return `Box ${mon.box}, row ${mon.row}, slot ${mon.column}`;
}

function monKey(mon) {
  return mon.box == null ? `party-${mon.slot}` : `box-${mon.box}-${mon.slot}`;
}

function displayTitle(mon) {
  if (mon.damaged) return 'Damaged Pokemon';
  if (mon.isEgg) return mon.nickname || 'Egg';
  return mon.species || 'Unknown Pokemon';
}

function hasDistinctNickname(mon) {
  if (mon.damaged || !mon.nickname) return false;
  return normalizeText(mon.nickname) !== normalizeText(mon.species);
}

function monAriaLabel(mon) {
  const parts = [displayTitle(mon)];
  if (hasDistinctNickname(mon)) parts.push(`nickname ${mon.nickname}`);
  if (mon.level != null) parts.push(`level ${mon.level}`);
  if (mon.shiny) parts.push('shiny');
  if (mon.nature) parts.push(mon.nature);
  if (mon.heldItemId != null) parts.push(`item ${mon.heldItemId}`);
  parts.push(locationText(mon));
  return parts.join(', ');
}

function matchesQuery(mon, needle) {
  if (!needle) return false;
  if (mon.damaged) return needle === 'damaged';
  if (normalizeText(mon.species).includes(needle)) return true;
  if (normalizeText(mon.nickname).includes(needle)) return true;
  if (mon.isEgg && needle === 'egg') return true;
  return false;
}

function markColor(mon) {
  if (mon.damaged) return '#a3322a';
  if (mon.isEgg) return '#9c6b16';
  return PALETTE[(mon.speciesId || 0) % PALETTE.length];
}

function MonTile({mon, selected, matched, onSelect}) {
  const title = displayTitle(mon);
  const nickname = hasDistinctNickname(mon) ? mon.nickname : '';
  return (
    <button
      type="button"
      className="save-boxes-slot"
      aria-pressed={selected}
      aria-label={monAriaLabel(mon)}
      data-match={matched || undefined}
      data-damaged={mon.damaged || undefined}
      onClick={() => onSelect(mon)}
    >
      <span className="save-boxes-slot-top">
        <span
          className="save-boxes-mark"
          aria-hidden="true"
          data-egg={mon.isEgg || undefined}
          data-damaged={mon.damaged || undefined}
          style={mon.damaged ? undefined : {backgroundColor: markColor(mon)}}
        />
        <span className="save-boxes-name">{title}</span>
      </span>
      {nickname && <span className="save-boxes-sub">{nickname}</span>}
      {!mon.damaged && (
        <span className="save-boxes-tags">
          {mon.level != null && <span className="save-boxes-tag">Lv {mon.level}</span>}
          {mon.shiny && (
            <span className="save-boxes-tag" data-shiny>
              <span className="save-boxes-star" aria-hidden="true" />
              Shiny
            </span>
          )}
          {mon.isEgg && <span className="save-boxes-tag">Egg</span>}
        </span>
      )}
      {mon.damaged && (
        <span className="save-boxes-tags">
          <span className="save-boxes-tag" data-damaged>Damaged</span>
        </span>
      )}
    </button>
  );
}

export default function SaveBoxes({game, save, request, time}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState('');
  const [parsed, setParsed] = useState(null);
  const [query, setQuery] = useState('');
  const [boxNumber, setBoxNumber] = useState(1);
  const [selected, setSelected] = useState(null);
  const searchId = useId();
  const readable = isReadableSave(save);

  useEffect(() => {
    setParsed(null);
    setFetchError('');
    setQuery('');
    setSelected(null);
    setBoxNumber(1);
  }, [game?.id, save?.id]);

  const loadSave = useCallback(async () => {
    setLoading(true);
    setFetchError('');
    try {
      const [response, {parseGen3Save}] = await Promise.all([
        request(`/games/${game.id}/saves/${save.id}/file`),
        import('./gen3Boxes.js'),
      ]);
      const buffer = typeof response.arrayBuffer === 'function'
        ? await response.arrayBuffer()
        : await (await response.blob()).arrayBuffer();
      const result = parseGen3Save(new Uint8Array(buffer));
      setParsed(result);
      if (result.ok) {
        const firstOccupied = result.boxes.find(box => box.slots.some(Boolean));
        setBoxNumber(firstOccupied ? firstOccupied.number : 1);
        setSelected(result.party[0] || firstOccupied?.slots.find(Boolean) || null);
      }
    } catch (error) {
      setFetchError(error?.message || 'Could not load that save.');
    } finally {
      setLoading(false);
    }
  }, [game?.id, save?.id, request]);

  const handleOpenChange = nextOpen => {
    setOpen(nextOpen);
    if (nextOpen && !parsed && !loading) {
      loadSave();
    }
  };

  const needle = useMemo(() => cleanQuery(query), [query]);

  const matches = useMemo(() => {
    if (!parsed?.ok || !needle) return [];
    const found = [];
    for (const mon of parsed.party) {
      if (matchesQuery(mon, needle)) found.push(mon);
    }
    for (const box of parsed.boxes) {
      for (const mon of box.slots) {
        if (mon && matchesQuery(mon, needle)) found.push(mon);
      }
    }
    return found;
  }, [parsed, needle]);

  const matchedKeys = useMemo(() => new Set(matches.map(monKey)), [matches]);
  const matchedBoxes = useMemo(
    () => new Set(matches.filter(mon => mon.box != null).map(mon => mon.box)),
    [matches]
  );

  const totalBoxMons = useMemo(() => {
    if (!parsed?.ok) return 0;
    return parsed.boxes.reduce((sum, box) => sum + box.slots.filter(Boolean).length, 0);
  }, [parsed]);

  const activeBox = useMemo(() => {
    if (!parsed?.ok || !parsed.boxes.length) return null;
    return parsed.boxes.find(box => box.number === boxNumber) || parsed.boxes[0];
  }, [parsed, boxNumber]);

  const jumpTo = mon => {
    if (mon.box != null) setBoxNumber(mon.box);
    setSelected(mon);
  };

  if (!readable) return null;

  const boxOccupied = activeBox ? activeBox.slots.filter(Boolean).length : 0;
  const activeBoxTitle = activeBox
    ? (activeBox.name.toLowerCase() === `box ${activeBox.number}` || activeBox.name.toLowerCase() === `box${activeBox.number}`
      ? `Box ${activeBox.number}`
      : `Box ${activeBox.number} (${activeBox.name})`)
    : '';

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        aria-label={`Pokemon in the save from ${time}`}
        onClick={() => handleOpenChange(true)}
      >
        Pokemon
      </Button>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogBackdrop />
        <DialogContent className="save-boxes-dialog">
          <div className="save-boxes-head">
            <div>
              <DialogTitle>Pokemon in {game.name}</DialogTitle>
              <DialogDescription>
                {parsed?.ok
                  ? [
                      parsed.trainer?.name && `Trainer ${parsed.trainer.name}`,
                      parsed.layoutLabel,
                      time,
                      `${parsed.party.length} in party, ${totalBoxMons} in boxes`,
                    ].filter(Boolean).join(' · ')
                  : `Saved ${time}`}
              </DialogDescription>
            </div>
            <DialogClose size="sm">Close</DialogClose>
          </div>

          {loading && <p className="save-boxes-empty" role="status">Reading save…</p>}
          {!loading && fetchError && <p role="alert">{fetchError}</p>}
          {!loading && !fetchError && parsed && !parsed.ok && (
            <p className="save-boxes-empty" role="status">{parsed.error}</p>
          )}

          {!loading && !fetchError && parsed?.ok && (
            <div className="save-boxes-body">
              <div className="save-boxes-search">
                <Field>
                  <FieldLabel htmlFor={searchId}>Find a Pokemon</FieldLabel>
                  <Input
                    id={searchId}
                    type="search"
                    value={query}
                    autoComplete="off"
                    placeholder="Search species or nickname, e.g. where is my Gengar"
                    onChange={event => setQuery(event.target.value)}
                  />
                </Field>
                {needle && (
                  <div className="save-boxes-results" role="status" aria-live="polite">
                    {matches.length === 0 ? (
                      <p>No Pokemon matching &ldquo;{query.trim()}&rdquo; in this save.</p>
                    ) : (
                      <>
                        <p>
                          Found {matches.length} {matches.length === 1 ? 'match' : 'matches'}:
                        </p>
                        <ul>
                          {matches.slice(0, 20).map(mon => (
                            <li key={monKey(mon)}>
                              <button type="button" className="save-boxes-hit" onClick={() => jumpTo(mon)}>
                                <strong>
                                  {displayTitle(mon)}
                                  {hasDistinctNickname(mon) ? ` (${mon.nickname})` : ''}
                                  {mon.level != null ? ` Lv ${mon.level}` : ''}
                                </strong>
                                <span>{locationText(mon)}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                )}
              </div>

              <section className="save-boxes-section" aria-labelledby={`${searchId}-party`}>
                <div className="save-boxes-section-head">
                  <h3 id={`${searchId}-party`}>Party</h3>
                  <span className="save-boxes-meta">{parsed.party.length} / 6</span>
                </div>
                {parsed.party.length === 0 ? (
                  <p className="save-boxes-empty">No Pokemon in party.</p>
                ) : (
                  <ol className="save-boxes-party">
                    {parsed.party.map(mon => (
                      <li key={monKey(mon)}>
                        <MonTile
                          mon={mon}
                          selected={selected != null && monKey(selected) === monKey(mon)}
                          matched={matchedKeys.has(monKey(mon))}
                          onSelect={setSelected}
                        />
                      </li>
                    ))}
                  </ol>
                )}
              </section>

              {selected && (
                <section className="save-boxes-detail" aria-label="Selected Pokemon details">
                  <h4>
                    {displayTitle(selected)}
                    {hasDistinctNickname(selected) ? ` “${selected.nickname}”` : ''}
                  </h4>
                  <dl>
                    <div>
                      <dt>Location</dt>
                      <dd>{locationText(selected)}</dd>
                    </div>
                    {selected.damaged ? (
                      <div>
                        <dt>Status</dt>
                        <dd>Damaged data (not guessed)</dd>
                      </div>
                    ) : (
                      <>
                        {selected.level != null && (
                          <div>
                            <dt>Level</dt>
                            <dd>{selected.level}</dd>
                          </div>
                        )}
                        {selected.nature && (
                          <div>
                            <dt>Nature</dt>
                            <dd>{selected.nature}</dd>
                          </div>
                        )}
                        {selected.shiny && (
                          <div>
                            <dt>Shiny</dt>
                            <dd>Yes</dd>
                          </div>
                        )}
                        {selected.heldItemId != null && (
                          <div>
                            <dt>Held item</dt>
                            <dd>Item #{selected.heldItemId}</dd>
                          </div>
                        )}
                        {selected.isEgg && (
                          <div>
                            <dt>Egg</dt>
                            <dd>Unhatched</dd>
                          </div>
                        )}
                      </>
                    )}
                  </dl>
                </section>
              )}

              {activeBox && (
                <section className="save-boxes-section" aria-labelledby={`${searchId}-boxes`}>
                  <div className="save-boxes-section-head">
                    <h3 id={`${searchId}-boxes`}>
                      {activeBoxTitle}
                    </h3>
                    <div className="save-boxes-nav">
                      <Badge>{boxOccupied} / 30</Badge>
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label="Previous box"
                        disabled={activeBox.number <= 1}
                        onClick={() => setBoxNumber(Math.max(1, activeBox.number - 1))}
                      >
                        Prev
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label="Next box"
                        disabled={activeBox.number >= parsed.boxes.length}
                        onClick={() => setBoxNumber(Math.min(parsed.boxes.length, activeBox.number + 1))}
                      >
                        Next
                      </Button>
                    </div>
                  </div>

                  <div className="save-boxes-tabs" role="group" aria-label="Choose a PC box">
                    {parsed.boxes.map(box => {
                      const count = box.slots.filter(Boolean).length;
                      return (
                        <button
                          key={box.number}
                          type="button"
                          className="save-boxes-tab"
                          aria-pressed={box.number === activeBox.number}
                          aria-label={`Box ${box.number}, ${count} Pokemon`}
                          data-hit={matchedBoxes.has(box.number) || undefined}
                          onClick={() => setBoxNumber(box.number)}
                        >
                          <span>Box {box.number}</span>
                          {count > 0 && <span className="save-boxes-tab-count">({count})</span>}
                        </button>
                      );
                    })}
                  </div>

                  {boxOccupied === 0 ? (
                    <p className="save-boxes-empty">{activeBoxTitle} is empty.</p>
                  ) : (
                    <ol className="save-boxes-grid" aria-label={`${activeBoxTitle} grid`}>
                      {activeBox.slots.map((mon, index) => (
                        <li key={index}>
                          {mon ? (
                            <MonTile
                              mon={mon}
                              selected={selected != null && monKey(selected) === monKey(mon)}
                              matched={matchedKeys.has(monKey(mon))}
                              onSelect={setSelected}
                            />
                          ) : (
                            <div className="save-boxes-empty-cell" aria-hidden="true" />
                          )}
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
