import React, { useEffect, useState } from 'react';
import SiteHeader from '../components/SiteHeader.jsx';
import { registerPageAgent } from '../components/ui/agent.js';
import Explore from './Explore.jsx';
import NearMe from './NearMe.jsx';
import { useNeed } from './Mode.jsx';
import { decodePlaceParam, useGeo, usePolling } from './live.js';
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
  const query = new URLSearchParams(window.location.search);
  const tab = query.get('tab');
  const from = decodePlaceParam(query.get('from'));
  const to = decodePlaceParam(query.get('to'));
  const ebike = query.get('ebike') === '1' || query.get('ebike') === 'true';
  const imported = query.get('import') || query.get('import_text') || null;
  if (tab === 'explore') return { tab: 'explore', trip: false, from: null, to: null, ebike: false, imported: null, typical: query.get('station') };
  if (tab === 'plan' || from || to || imported) return { tab: 'near', trip: true, from, to, ebike, imported };
  return { tab: 'near', trip: false, from: null, to: null, ebike: false, imported: null };
}

export default function BikesApp() {
  useEffect(() => registerPageAgent(), []);
  useEffect(() => {
    let link = document.querySelector('link[rel="manifest"]');
    const created = !link;
    const prevHref = link?.getAttribute('href') ?? null;
    if (!link) {
      link = document.createElement('link');
      link.rel = 'manifest';
      document.head.appendChild(link);
    }
    link.href = '/bikes.webmanifest';
    return () => {
      if (created) link.remove();
      else if (prevHref) link.href = prevHref;
    };
  }, []);
  const [start] = useState(initialRoute);
  const [tab, setTab] = useState(start.tab);
  // The station whose typical hours Explore opens on.
  const [typical, setTypical] = useState(start.typical ?? null);
  // The map stays mounted behind Explore, so its trip and open station are there on the way back.
  const [mapSeen, setMapSeen] = useState(start.tab === 'near');
  const openTab = (next) => {
    if (next === 'near') setMapSeen(true);
    else setTypical(null);
    setTab(next);
  };
  const [focus] = useState(initialFocus);
  const [need, setNeed] = useNeed();
  const [geo, locate, gps] = useGeo();
  // Where Near me answers from: a searched place, station or dropped pin, else you.
  const [place, setPlace] = useState(null);
  const you = geo.status === 'ready' ? { kind: 'you', name: 'You', lat: geo.lat, lng: geo.lng } : null;
  const origin = place ?? you;
  const locateHere = () => {
    setPlace(null);
    if (geo.status === 'ready' && !gps.watching) gps.startWatch();
    locate();
  };
  // One live feed for the map, station search, and trip planning; Explore does not need it.
  const live = usePolling('live', {}, tab !== 'explore');
  return (
    <div className={`bk-page${tab === 'near' ? ' is-map' : ''}`} data-mode={need}>
      <SiteHeader product="Bikes" to="/bikes" icon="🚲">
        <nav className="bk-tabs" role="tablist" aria-label="Cozy Bikes">
          {TABS.map((t) => (
            <button key={t.key} type="button" role="tab" className="bk-tab"
              aria-selected={tab === t.key} onClick={() => openTab(t.key)}>{t.label}</button>
          ))}
        </nav>
      </SiteHeader>
      <main className="bk-main">
        {mapSeen && (
          <NearMe active={tab === 'near'} onTypicalHours={(place) => { setTypical(place.station); setTab('explore'); }} origin={origin} you={you} geo={geo} watching={gps.watching}
            locate={locateHere} onStartWatch={gps.startWatch} onOrigin={setPlace}
            need={need} setNeed={setNeed} live={live} focus={focus}
            initialTrip={start.trip} initialTripFrom={start.from} initialTripTo={start.to}
            initialEbike={start.ebike} initialImport={start.imported} />
        )}
        {tab === 'explore' && (
          <Explore key={typical ?? 'all'} initialStation={typical} onBack={typical && mapSeen ? () => openTab('near') : null} />
        )}
      </main>
    </div>
  );
}
