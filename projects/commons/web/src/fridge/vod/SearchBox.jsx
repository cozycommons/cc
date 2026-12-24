import React, { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Search, X } from 'lucide-react';

const TYPING_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"], [role="listbox"]';

export default function SearchBox({ value, onChange, onFocus, onSubmit }) {
  const inputRef = useRef(null);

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

  return (
    <form
      role="search"
      className="fridge-search"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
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
        onFocus={onFocus}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          if (value) onChange('');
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
    </form>
  );
}
