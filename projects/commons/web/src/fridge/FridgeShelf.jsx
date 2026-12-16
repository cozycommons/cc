import React, { useEffect, useState } from 'react';
import { Snowflake } from 'lucide-react';
import { NO_CONTENT_ORIGIN, openEntry } from './fridgeContent.js';

export default function FridgeShelf({ request }) {
  const [games, setGames] = useState([]);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let cancelled = false;
    request('/fridge/library')
      .then((answer) => { if (!cancelled) setGames((answer?.items || []).filter((item) => item.kind === 'game')); })
      .catch(() => { if (!cancelled) setGames([]); });
    return () => { cancelled = true; };
  }, [request]);
  if (games.length === 0) return null;
  const ticket = (libraryId) => request(`/fridge/library/${encodeURIComponent(libraryId)}/ticket`, 'POST', {}).then((answer) => answer.base_url);
  const launch = async (game) => {
    setNotice('');
    try { if (!(await openEntry(ticket, game))) setNotice(NO_CONTENT_ORIGIN); } catch (err) { setNotice(err?.message || 'Could not open this game.'); }
  };
  return <section className="portal-panel" aria-labelledby="portal-fridge">
    <h2 id="portal-fridge"><Snowflake />From your fridge</h2>
    <div className="portal-panel-body">
      {notice && <p role="status">{notice}</p>}
      <ul className="portal-related">{games.map((game) => <li key={game.library_id}>
        <button type="button" onClick={() => launch(game)}>{game.label}</button>
      </li>)}</ul>
    </div>
  </section>;
}
