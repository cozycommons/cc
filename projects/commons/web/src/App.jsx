import {KidsOpening} from './KidsOpening.jsx';
import React from 'react';
import CspBoundary from './CspBoundary.jsx';
import { lazyWithRecovery } from './lazyWithRecovery.js';
import { optionalImport } from './optionalImport.js';
import { sharedImport } from './sharedImport.js';
import { recoverChunkLoad } from './chunkRecovery.js';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import ArcadeSkeleton from './arcade/ArcadeSkeleton.jsx';
const ArcadeShareBridge = lazyWithRecovery(() => import('./arcade/ArcadeShareBridge.jsx'));
// Counting visits must never take a page down.
const RouteAnalytics = React.lazy(() => optionalImport(() => import('./analytics/RouteAnalytics.jsx')).catch(() => ({ default: () => null })));
const SupabaseProvider = lazyWithRecovery(() => import('./contexts/LazySupabaseProvider.jsx'));
const loadDiceApp = sharedImport(() => import('./dice/App.jsx'));
const loadTripsApp = sharedImport(() => import('./trips/TripsApp.jsx'));
const loadFloorPlannerApp = sharedImport(() => import('./floor-planner/App.jsx'));
const loadSmartHomeApp = sharedImport(() => import('./smart-home/SmartHomeApp.jsx'));
const loadSmartHomeSimulator = sharedImport(() => import('./smart-home/SmartHomeSimulator.jsx'));
const loadCoachApp = sharedImport(() => import('./coach/CoachApp.jsx'));
const loadArcade = sharedImport(() => import('./arcade/Arcade.jsx'));
const loadHaloLobby = sharedImport(() => import('./arcade/HaloLobby.jsx'));
const loadH1Lobby = sharedImport(() => import('./arcade/H1Lobby.jsx'));
const loadOpenbfLobby = sharedImport(() => import('./arcade/OpenbfLobby.jsx'));
const loadBo1Lobby = sharedImport(() => import('./arcade/Bo1Lobby.jsx'));
const loadMw3Lobby = sharedImport(() => import('./arcade/Mw3Lobby.jsx'));
const loadMw2Lobby = sharedImport(() => import('./arcade/Mw2Lobby.jsx'));
const loadMinecraftLobby = sharedImport(() => import('./arcade/MinecraftLobby.jsx'));
const loadArcadeProfile = sharedImport(() => import('./arcade/ArcadeProfile.jsx'));
const loadArcadeSaves = sharedImport(() => import('./arcade/ArcadeSaves.jsx'));
const loadKidsArcade = sharedImport(() => import('./arcade/KidsArcade.jsx'));
function loadArcadeWithCatalog() {
  optionalImport(() => import('./arcade/guestCatalog.js')).then(catalog => catalog.prefetchGuestCatalog()).catch(() => {});
  return loadArcade();
}
const CommonsHome = lazyWithRecovery(() => import('./design/CommonsHome.jsx'));
const Admin = React.lazy(() => import('./admin/Admin.jsx'));
const DiceApp = lazyWithRecovery(loadDiceApp);

const Crowdset = lazyWithRecovery(() => import('./crowdset/Crowdset.jsx'));
const TripsApp = lazyWithRecovery(loadTripsApp);
const Fantasy = lazyWithRecovery(() => import('./fantasy/Fantasy.jsx'));
const FloorPlannerApp = lazyWithRecovery(loadFloorPlannerApp);
const SmartHomeApp = lazyWithRecovery(loadSmartHomeApp);
const SmartHomeSimulator = lazyWithRecovery(loadSmartHomeSimulator);
const Connect = lazyWithRecovery(() => import('./connect/Connect.jsx'));
const BikesApp = lazyWithRecovery(() => import('./bikes/BikesApp.jsx'));
const SprintApp = lazyWithRecovery(() => import('./sprint/SprintApp.jsx'));
const LegacyChefsSignIn = lazyWithRecovery(() => import('./chefs/LegacyChefsSignIn.jsx'));
const ChefsRoutes = lazyWithRecovery(() => import('./chefs/ChefsRoutes.jsx'));
const CoachApp = lazyWithRecovery(loadCoachApp);
const Arcade = lazyWithRecovery(loadArcade);
const LauncherPage = lazyWithRecovery(() => import('./arcade/LauncherPage.jsx'));
const ArcadeProfile = lazyWithRecovery(loadArcadeProfile);
const ArcadeSaves = lazyWithRecovery(loadArcadeSaves);
const KidsArcade = lazyWithRecovery(loadKidsArcade);
const HaloLobby = lazyWithRecovery(loadHaloLobby);
const H1Lobby = lazyWithRecovery(loadH1Lobby);
const OpenbfLobby = lazyWithRecovery(loadOpenbfLobby);
const Bo1Lobby = lazyWithRecovery(loadBo1Lobby);
const Mw3Lobby = lazyWithRecovery(loadMw3Lobby);
const Mw2Lobby = lazyWithRecovery(loadMw2Lobby);
const MinecraftLobby = lazyWithRecovery(loadMinecraftLobby);
const Account = lazyWithRecovery(() => import('./account/Account.jsx'));
const TesterLogin = lazyWithRecovery(() => import('./account/TesterLogin.jsx'));
const FridgeLibrary = lazyWithRecovery(() => import('./fridge/FridgeLibrary.jsx'));
const OAuthConsent = lazyWithRecovery(() => import('./auth/OAuthConsent.jsx'));

const DesignIndex = lazyWithRecovery(() => import('./design/DesignIndex.jsx'));
const DiceDesignApp = lazyWithRecovery(() => import('@cozy/design-system/dice/App.jsx'));
const CanvasEntry = lazyWithRecovery(() => import('./canvas/CanvasEntry.jsx'));

// The app chunk would otherwise only start downloading after the lazy Supabase
// provider resolves and renders it; start both together. Load errors surface
// through the lazy component itself. Only the loading screen shows until then.
function PreloadedSupabaseRoute({ load, children }) {
  load().catch(error => { recoverChunkLoad(error); });
  return <SupabaseProvider>{children}</SupabaseProvider>;
}

function LegacyCrowdsetRedirect() {
  const { search, hash } = useLocation();
  return <Navigate replace to={`/crowdset${search}${hash}`} />;
}

function LegacyVitalRedirect() {
  const { search } = useLocation();
  const target = `https://vital.cozycommons.dev${search}`;
  React.useEffect(() => {
    window.location.replace(target);
  }, [target]);
  return <main><a href={target}>Open VITAL Brooklyn live headcount</a></main>;
}

function LegacyRhinoRushRedirect() {
  const { search } = useLocation();
  // Sign-in can return here with session tokens in the address, so only the scene goes to the other site.
  const scene = new URLSearchParams(search).get('scene');
  const url = new URL('https://rhino-rush.cozycommons.dev/');
  if (scene) url.searchParams.set('scene', scene);
  const target = url.href;
  React.useEffect(() => {
    window.location.replace(target);
  }, [target]);
  return <main><a href={target}>Open Rhino Rush</a></main>;
}

function LegacyChefsRedirect({ sousVide = false }) {
  const { pathname, search, hash } = useLocation();
  if (window.location.hostname !== 'cozycommons.dev') {
    return sousVide ? <Navigate replace to={`/chefs/sousvide${search}${hash}`} />
      : <React.Suspense fallback={null}><ChefsRoutes /></React.Suspense>;
  }
  const path = sousVide ? '/chefs/sousvide' : /^\/chefs\/?$/i.test(pathname) ? '/' : pathname;
  return <ChefsExternalRedirect target={`https://chefs.cozycommons.dev${path}${search}${hash}`} />;
}

function ChefsExternalRedirect({ target }) {
  React.useEffect(() => { window.location.replace(target); }, [target]);
  return <main><a href={target}>Open Cozy Chefs</a></main>;
}

const TripsSplash = () => <p role="status" className="commons-theme min-h-svh bg-background px-6 py-7 text-muted-foreground">Opening Cozy Trips…</p>;
const TapeSplash = () => <p role="status" className="commons-theme min-h-svh bg-background px-6 py-7 text-muted-foreground">Opening Tape…</p>;

function FallbackRedirect() {
  const { pathname, search, hash } = useLocation();
  const profile = pathname.match(/^\/tape@([a-zA-Z0-9_-]{2,30})\/?$/);
  return <Navigate replace to={profile ? `/tape/@${profile[1]}${search}${hash}` : '/'} />;
}

export default function App() {
  return (
    <BrowserRouter>
      <CspBoundary>
        <React.Suspense fallback={null}><RouteAnalytics /></React.Suspense>
        <Routes>
          <Route path="/arcade" element={<React.Suspense fallback={<ArcadeSkeleton page />}><PreloadedSupabaseRoute load={loadArcadeWithCatalog}><Arcade /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/arcade/lobbies" element={<Navigate replace to="/arcade?show=friends" />} />
          <Route path="/arcade/cousin-game" element={<LegacyRhinoRushRedirect />} />
          <Route path="/arcade/launcher" element={<React.Suspense fallback={<ArcadeSkeleton page />}><LauncherPage /></React.Suspense>} />
          <Route path="/arcade/profile/:handle?" element={<React.Suspense fallback={<ArcadeSkeleton page />}><PreloadedSupabaseRoute load={loadArcadeProfile}><ArcadeProfile /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/arcade/saves" element={<React.Suspense fallback={<ArcadeSkeleton page />}><PreloadedSupabaseRoute load={loadArcadeSaves}><ArcadeSaves /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/arcade/kids" element={<React.Suspense fallback={<KidsOpening />}><PreloadedSupabaseRoute load={loadKidsArcade}><KidsArcade /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/arcade/halo/:code?" element={<React.Suspense fallback={<p>Opening Cozy Halo…</p>}><PreloadedSupabaseRoute load={loadHaloLobby}><HaloLobby /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/arcade/h1/:code?" element={<React.Suspense fallback={<p>Opening Cozy MWR…</p>}><PreloadedSupabaseRoute load={loadH1Lobby}><H1Lobby /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/arcade/openbf/:code?" element={<React.Suspense fallback={<p>Opening Battlefront lobby…</p>}><PreloadedSupabaseRoute load={loadOpenbfLobby}><OpenbfLobby /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/arcade/bo1/:code?" element={<React.Suspense fallback={<p>Opening Black Ops 1 lobby…</p>}><PreloadedSupabaseRoute load={loadBo1Lobby}><Bo1Lobby /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/arcade/mw3/:code?" element={<React.Suspense fallback={<p>Opening Modern Warfare 3 lobby…</p>}><PreloadedSupabaseRoute load={loadMw3Lobby}><Mw3Lobby key="mw3" /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/arcade/mw2/:code?" element={<React.Suspense fallback={<p>Opening Modern Warfare 2 lobby…</p>}><PreloadedSupabaseRoute load={loadMw2Lobby}><Mw2Lobby /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/arcade/minecraft" element={<React.Suspense fallback={<p>Opening Beta Minecraft…</p>}><PreloadedSupabaseRoute load={loadMinecraftLobby}><MinecraftLobby /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/arcade/s/:code" element={<React.Suspense fallback={null}><SupabaseProvider><ArcadeShareBridge /></SupabaseProvider></React.Suspense>} />
          <Route path="/admin/*" element={<React.Suspense fallback={<p>Loading…</p>}><Admin /></React.Suspense>} />
          <Route path="/" element={<React.Suspense fallback={null}><CommonsHome /></React.Suspense>} />
          <Route path="/trips/*" element={<React.Suspense fallback={<TripsSplash />}><PreloadedSupabaseRoute load={loadTripsApp}><TripsApp /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/floor-planner/*" element={<React.Suspense fallback={<p>Opening Floor Planner…</p>}><PreloadedSupabaseRoute load={loadFloorPlannerApp}><FloorPlannerApp /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/smart-home/simulator" element={<React.Suspense fallback={<p>Opening simulator…</p>}><PreloadedSupabaseRoute load={loadSmartHomeSimulator}><SmartHomeSimulator /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/smart-home/*" element={<React.Suspense fallback={<p>Opening Smart Home…</p>}><PreloadedSupabaseRoute load={loadSmartHomeApp}><SmartHomeApp /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/connect" element={<React.Suspense fallback={<p>Loading…</p>}><Connect /></React.Suspense>} />
          <Route path="/account" element={<React.Suspense fallback={<p>Loading…</p>}><Account /></React.Suspense>} />
          <Route path="/account/tester-login" element={<React.Suspense fallback={<p>Signing in…</p>}><TesterLogin /></React.Suspense>} />
          <Route path="/fridge" element={<React.Suspense fallback={<p>Loading…</p>}><FridgeLibrary /></React.Suspense>} />
          <Route path="/oauth/consent" element={<React.Suspense fallback={<p>Loading connection request…</p>}><SupabaseProvider><OAuthConsent /></SupabaseProvider></React.Suspense>} />
          <Route path="/bikes" element={<React.Suspense fallback={null}><BikesApp /></React.Suspense>} />
          <Route path="/sprint" element={<React.Suspense fallback={null}><SprintApp /></React.Suspense>} />
          <Route path="/vital" element={<LegacyVitalRedirect />} />
          <Route path="/sousvide" element={<LegacyChefsRedirect sousVide />} />
          <Route path="/chefs-sign-in" element={<React.Suspense fallback={null}><LegacyChefsSignIn /></React.Suspense>} />
          <Route path="/chefs/*" element={<LegacyChefsRedirect />} />
          <Route path="/tape/*" element={<React.Suspense fallback={<TapeSplash />}><PreloadedSupabaseRoute load={loadCoachApp}><CoachApp /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/coach/*" element={<React.Suspense fallback={<TapeSplash />}><PreloadedSupabaseRoute load={loadCoachApp}><CoachApp /></PreloadedSupabaseRoute></React.Suspense>} />
          <Route path="/fantasy/*" element={<React.Suspense fallback={null}><Fantasy /></React.Suspense>} />
          <Route path="/crowdset/:slug?" element={<React.Suspense fallback={<p>Opening Crowdset…</p>}><Crowdset /></React.Suspense>} />
          <Route path="/crowd-set" element={<LegacyCrowdsetRedirect />} />
          <Route path="/design" element={<React.Suspense fallback={null}><DesignIndex /></React.Suspense>} />
          <Route path="/design/dice" element={<React.Suspense fallback={null}><DiceDesignApp /></React.Suspense>} />
          <Route path="/canvas" element={<React.Suspense fallback={<p>Opening Canvas…</p>}><CanvasEntry /></React.Suspense>} />
          <Route path="/__canvas" element={<React.Suspense fallback={<p>Opening Canvas…</p>}><CanvasEntry /></React.Suspense>} />
          <Route
            path="/dice/*"
            element={(
              <React.Suspense fallback={<p>Opening Dice…</p>}>
                <PreloadedSupabaseRoute load={loadDiceApp}><DiceApp /></PreloadedSupabaseRoute>
              </React.Suspense>
            )}
          />
          <Route path="*" element={<FallbackRedirect />} />
        </Routes>
      </CspBoundary>
    </BrowserRouter>
  );
}
