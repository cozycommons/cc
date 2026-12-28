import { useRef, useState } from 'react';
import { commonsRequest } from '../components/commonsIdentity.js';

const IDS_PER_SAVE = 100;

// Switches flip at once. Changes made while one save is running go out together in the next.
export function useSaves(onSaved, onFailed) {
  const waiting = useRef(new Map());
  const running = useRef(false);
  const [changes, setChanges] = useState([]);
  const show = () => setChanges([...waiting.current.values()]);

  const send = async () => {
    if (running.current) return;
    running.current = true;
    while (waiting.current.size > 0) {
      const all = [...waiting.current.entries()];
      const { person, on } = all[0][1];
      const batch = all.filter(([, change]) => change.person === person && change.on === on).slice(0, IDS_PER_SAVE);
      const settle = () => batch.forEach(([key, change]) => {
        if (waiting.current.get(key) === change) waiting.current.delete(key);
      });
      try {
        const answer = await commonsRequest('/fridge/grants', {
          method: 'PUT',
          body: { grantee_user_id: person, shared: on, library_ids: batch.map(([, change]) => change.library) },
        });
        settle();
        onSaved(answer.grants || []);
      } catch (err) {
        settle();
        onFailed(err);
      }
      show();
    }
    running.current = false;
  };

  const save = (person, libraries, on) => {
    for (const library of libraries) {
      const key = `${person}/${library}`;
      waiting.current.delete(key);
      waiting.current.set(key, { person, library, on });
    }
    show();
    send();
  };
  return [changes, save];
}
