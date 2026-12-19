import React, { useState } from 'react';
import SiteHeader from '../components/SiteHeader.jsx';
import Explore from './Explore.jsx';
import NearMe from './NearMe.jsx';
import { modeOf, useNeed } from './Mode.jsx';
import { useGeo, usePolling } from './live.js';
import '@cozy/design-system/cozy-wabi/components.css';
import './bikes.css';

const TABS = [{ key: 'near', label: 'Map' }, { key: 'explore', label: 'Explore' }];

// A shared map link: /bikes?lat=&lng=&radius=&station= opens the map on that view.
function initialFocus() {
  const query = new URLSearchParams(window.location.search);
  const lat = Number(query.get('lat')), lng = Number(query.get('lng'));
  if (!query.has('lat') || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const radius = Number(query.get('radius'));
  return { lat, lng, radius: Number.isFinite(radius) && radius > 0 ? radius : undefined, station: query.get('station')?.split(',')[0] || null };
}

function initialRoute() {
  const tab = new URLSearchParams(window.location.search).get('tab');
  if (tab === 'explore') return { tab: 'explore', trip: false };
  if (tab === 'plan') return { tab: 'near', trip: true };
  return { tab: 'near', trip: false };
}

export default function BikesApp() {
  const [start] = useState(initialRoute);
  const [tab, setTab] = useState(start.tab);
  const [focus] = useState(initialFocus);
  const [need, setNeed] = useNeed();
  const [geo, locate] = useGeo();
  // Where Near me answers from: a searched place, station or dropped pin, else you.
  const [place, setPlace] = useState(null);
  const you = geo.status === 'ready' ? { kind: 'you', name: 'You', lat: geo.lat, lng: geo.lng } : null;
  const origin = place ?? you;
  const locateHere = () => { setPlace(null); locate(); };
  // One live feed for the map, station search, and trip planning; Explore does not need it.
  const live = usePolling('live', {}, tab !== 'explore');
  return (
    <div className={`bk-page${tab === 'near' ? ' is-map' : ''}`} data-mode={modeOf(need)}>
      <SiteHeader product="Bikes" to="/bikes" icon="🚲" onSignIn={null}>
        <nav className="bk-tabs" role="tablist" aria-label="Cozy Bikes">
          {TABS.map((t) => (
            <button key={t.key} type="button" role="tab" className="bk-tab"
              aria-selected={tab === t.key} onClick={() => setTab(t.key)}>{t.label}</button>
          ))}
        </nav>
      </SiteHeader>
      <main className="bk-main">
        {tab === 'near' && (
          <NearMe origin={origin} you={you} geo={geo} locate={locateHere} onOrigin={setPlace} need={need} setNeed={setNeed}
            live={live} focus={focus} initialTrip={start.trip} />
        )}
        {tab === 'explore' && <Explore />}
      </main>
    </div>
  );
}
