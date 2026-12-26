import { useCallback, useRef, useState } from 'react';
import { commonsRequest } from '../components/commonsIdentity.js';

const MOST_AT_ONCE = 100;

function changed(grants, person, shared, libraryIds) {
  const ids = libraryIds && new Set(libraryIds);
  const kept = grants.filter((grant) => grant.grantee_user_id !== person.id || (ids && !ids.has(grant.library_id)));
  if (!shared) return kept;
  return [...kept, ...libraryIds.map((id) => ({ library_id: id, grantee_user_id: person.id, grantee_name: person.name || null }))];
}

// Shows each change at once and saves them in order. A change that fails goes back to what the server last said.
export function useGrants() {
  const [grants, setGrants] = useState(null);
  const [saving, setSaving] = useState(false);
  const saved = useRef([]);
  const queue = useRef(Promise.resolve());
  const waiting = useRef(0);

  const load = useCallback((list) => {
    saved.current = list;
    setGrants(list);
  }, []);

  const change = useCallback((person, shared, libraryIds) => {
    waiting.current += 1;
    setSaving(true);
    setGrants((list) => changed(list, person, shared, libraryIds));
    const sent = queue.current.then(async () => {
      let start = 0;
      do {
        const answer = await commonsRequest('/fridge/grants', {
          method: 'PUT',
          body: {
            grantee_user_id: person.id, shared,
            ...(libraryIds ? { library_ids: libraryIds.slice(start, start + MOST_AT_ONCE) } : {}),
          },
        });
        saved.current = answer.grants || [];
        start += MOST_AT_ONCE;
      } while (libraryIds && start < libraryIds.length);
    });
    queue.current = sent.catch(() => {}).then(() => {
      waiting.current -= 1;
      if (waiting.current > 0) return;
      setGrants(saved.current);
      setSaving(false);
    });
    return sent;
  }, []);

  return { grants, saving, load, change };
}
