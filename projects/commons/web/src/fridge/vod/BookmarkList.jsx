import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Check, Copy, Pencil, Trash2, X } from 'lucide-react';
import { formatTime } from '../fridgeContent.js';

const BookmarkList = React.memo(function BookmarkList({
  bookmarks = [],
  onSelect,
  onRename,
  onCopy,
  onRemove,
}) {
  const [editingId, setEditingId] = useState(null);
  const [draft, setDraft] = useState('');

  const startEdit = (bookmark) => {
    setEditingId(bookmark.id);
    setDraft(bookmark.label || '');
  };

  const cancelEdit = () => {
    setEditingId(null);
    setDraft('');
  };

  const commitEdit = (id) => {
    const trimmed = draft.trim();
    if (trimmed) onRename?.(id, trimmed);
    setEditingId(null);
    setDraft('');
  };

  if (bookmarks.length === 0) {
    return (
      <div className="fridge-rail__scroll">
        <p className="fridge-rail__empty">No saved moments yet. Press B or click Save to mark a timestamp.</p>
      </div>
    );
  }

  return (
    <div className="fridge-rail__scroll">
      <ol className="fridge-rail__list fridge-bookmark-list">
        {bookmarks.map((bookmark) => {
          const isEditing = editingId === bookmark.id;
          return (
            <li key={bookmark.id} className="fridge-bookmark-row">
              {isEditing ? (
                <div className="fridge-bookmark-edit">
                  <span className="fridge-chapter__time">{formatTime(bookmark.t)}</span>
                  <Input
                    type="text"
                    className="fridge-bookmark-edit__input"
                    aria-label="Bookmark label"
                    value={draft}
                    autoFocus
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        commitEdit(bookmark.id);
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        cancelEdit();
                      }
                    }}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    className="fridge-pill fridge-pill--ghost fridge-pill--icon"
                    aria-label="Save label"
                    onClick={() => commitEdit(bookmark.id)}
                  >
                    <Check aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    className="fridge-pill fridge-pill--ghost fridge-pill--icon"
                    aria-label="Cancel rename"
                    onClick={cancelEdit}
                  >
                    <X aria-hidden="true" />
                  </Button>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    className="fridge-chapter-btn fridge-bookmark-btn"
                    onClick={() => onSelect?.(bookmark)}
                  >
                    <span className="fridge-chapter__time">{formatTime(bookmark.t)}</span>
                    <span className="fridge-chapter__text">
                      <span className="fridge-rail__title">{bookmark.label}</span>
                    </span>
                  </button>
                  <div className="fridge-bookmark-actions">
                    <Button
                      type="button"
                      variant="ghost"
                      className="fridge-pill fridge-pill--ghost fridge-pill--icon"
                      aria-label={`Rename ${bookmark.label}`}
                      title="Rename"
                      onClick={() => startEdit(bookmark)}
                    >
                      <Pencil aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      className="fridge-pill fridge-pill--ghost fridge-pill--icon"
                      aria-label={`Copy link for ${bookmark.label}`}
                      title="Copy link"
                      onClick={() => onCopy?.(bookmark)}
                    >
                      <Copy aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      className="fridge-pill fridge-pill--ghost fridge-pill--icon"
                      aria-label={`Delete ${bookmark.label}`}
                      title="Delete"
                      onClick={() => onRemove?.(bookmark.id)}
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
});

export default BookmarkList;
