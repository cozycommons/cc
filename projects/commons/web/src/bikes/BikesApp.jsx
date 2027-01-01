import React, { useEffect, useState } from 'react';
import SiteHeader from '../components/SiteHeader.jsx';
import { registerPageAgent } from '../components/ui/agent.js';
import { BikesIcon } from '../projects/ProjectIcons.jsx';
import Explore from './Explore.jsx';
import NearMe from './NearMe.jsx';
import { useNeed } from './Mode.jsx';
import { decodePlaceParam, inServiceArea, rememberSpot, useGeo, usePolling } from './live.js';
import '@cozy/design-system/commons/components.css';
import './bikes.css';

const TABS = [{ key: 'near', label: 'Map' }, { key: 'explore', label: 'Explore' }];

// A shared map link: /bikes?lat=&lng=&radius=&station= opens the map on that view.
function initialFocus() {
  const query = new URLSearchParams(window.location.search);
  const lat = Number(query.get('lat')), lng = Number(query.get('lng'));
  if (!inServiceArea({ lat, lng })) return null;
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
    const prevTitle = document.title;
    document.title = 'Cozy Bikes';
    // iOS reads the first matching tag in <head> and ignores duplicates.
    const restore = [
      ['link', 'link[rel="manifest"]', { rel: 'manifest' }, 'href', '/bikes.webmanifest'],
      ['link', 'link[rel="apple-touch-icon"]', { rel: 'apple-touch-icon', sizes: '180x180' }, 'href', '/bikes-icon-180.png'],
      ['link', 'link[rel="icon"][type="image/svg+xml"]', { rel: 'icon', type: 'image/svg+xml' }, 'href', '/bikes-icon.svg'],
      ['meta', 'meta[name="apple-mobile-web-app-capable"]', { name: 'apple-mobile-web-app-capable' }, 'content', 'yes'],
      ['meta', 'meta[name="apple-mobile-web-app-title"]', { name: 'apple-mobile-web-app-title' }, 'content', 'Bikes'],
      ['meta', 'meta[name="theme-color"]', { name: 'theme-color' }, 'content', '#f8fafc'],
    ].map(([tag, selector, attrs, attribute, value]) => {
      const existing = document.head.querySelector(selector);
      const element = existing || document.createElement(tag);
      const previous = element.getAttribute(attribute);
      if (!existing) Object.entries(attrs).forEach(([k, v]) => element.setAttribute(k, v));
      element.setAttribute(attribute, value);
      if (!existing) document.head.append(element);
      return () => {
        if (!existing) element.remove();
        else if (previous === null) element.removeAttribute(attribute);
        else element.setAttribute(attribute, previous);
      };
    });
    return () => {
      document.title = prevTitle;
      restore.forEach((undo) => undo());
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
      <SiteHeader product="Bikes" to="/bikes" icon={<BikesIcon />}>
        <nav className="bk-tabs" role="tablist" aria-label="Cozy Bikes">
          {TABS.map((t) => (
            <button key={t.key} type="button" role="tab" className="bk-tab"
              aria-selected={tab === t.key} onClick={() => openTab(t.key)}>{t.label}</button>
          ))}
        </nav>
      </SiteHeader>
      <main className="bk-main">
        {mapSeen && (
          <NearMe active={tab === 'near'} onExplore={(place) => { setTypical(place.station); setTab('explore'); }} origin={origin} you={you} geo={geo} watching={gps.watching}
            locate={locateHere} onStartWatch={gps.startWatch} onOrigin={(next) => { rememberSpot(next); setPlace(next); }}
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
