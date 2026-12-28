import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Clock, Search, X } from 'lucide-react';

const TYPING_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"], [role="listbox"]';

export default function SearchBox({
  value,
  onChange,
  onFocus,
  onSubmit,
  recent = [],
  onPickRecent,
  onRemoveRecent,
  onClearRecent,
}) {
  const inputRef = useRef(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== '/' || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.target?.closest?.(TYPING_SELECTOR)) return;
      event.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const showRecent = open && value.trim() === '' && recent.length > 0;

  return (
    <form
      role="search"
      className="fridge-search"
      onSubmit={(event) => {
        event.preventDefault();
        setOpen(false);
        onSubmit();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <Search className="fridge-search__icon" aria-hidden="true" />
      <Input
        ref={inputRef}
        type="search"
        className="fridge-search__input"
        aria-label="Search your fridge"
        aria-keyshortcuts="/"
        placeholder="Titles, artists, genres"
        autoComplete="off"
        enterKeyHint="search"
        maxLength={200}
        value={value}
        onFocus={() => {
          setOpen(true);
          onFocus?.();
        }}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          if (value) onChange('');
          else if (showRecent) setOpen(false);
          else event.currentTarget.blur();
        }}
      />
      {value ? (
        <Button
          type="button"
          variant="ghost"
          className="fridge-pill fridge-pill--ghost fridge-pill--icon fridge-search__clear"
          aria-label="Clear search"
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
        >
          <X aria-hidden="true" />
        </Button>
      ) : <kbd className="fridge-search__key" aria-hidden="true">/</kbd>}
      {showRecent && (
        <div className="fridge-search__recent" role="region" aria-label="Recent searches">
          <div className="fridge-search__recent-head">
            <span>Recent searches</span>
            {onClearRecent && (
              <button
                type="button"
                className="fridge-search__recent-clear"
                onClick={() => {
                  onClearRecent();
                  setOpen(false);
                  inputRef.current?.focus();
                }}
              >
                Clear
              </button>
            )}
          </div>
          <ul className="fridge-search__recent-list">
            {recent.map((term) => (
              <li key={term} className="fridge-search__recent-item">
                <button
                  type="button"
                  className="fridge-search__recent-pick"
                  onClick={() => {
                    onPickRecent?.(term);
                    setOpen(false);
                  }}
                >
                  <Clock aria-hidden="true" />
                  <span>{term}</span>
                </button>
                {onRemoveRecent && (
                  <button
                    type="button"
                    className="fridge-search__recent-remove"
                    aria-label={`Remove ${term} from recent searches`}
                    onClick={() => onRemoveRecent(term)}
                  >
                    <X aria-hidden="true" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </form>
  );
}
