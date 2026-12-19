import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { diceV2Api, useDiceQuery } from '../client.js';
import MatchList from '../components/MatchList.jsx';
import { ConfirmDialog, Empty, ErrorBanner, PlayerAvatar, QueryState, Switch } from '../components/Primitives.jsx';
import { plural } from '../format.js';

function normalizeE164(raw) {
  const trimmed = String(raw || '').trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  if (trimmed.startsWith('+')) return `+${digits}`;
  return digits.length === 10 ? `+1${digits}` : `+${digits}`;
}

function ProfileSummary({ profile, isOwn }) {
  const rivalry = !isOwn && profile.head_to_head;
  return (
    <section className="dv-stack-md">
      <div className="dv-profile">
        <PlayerAvatar id={profile.user_id} name={profile.display_name} url={profile.avatar_url} size={84} />
        <div style={{ minWidth: 0 }}>
          <h2>{profile.display_name}</h2>
          <p className="dv-note">{plural(profile.games_played, 'game')}{profile.is_anonymous && isOwn ? ', playing anonymously' : ''}</p>
        </div>
      </div>
      <dl className="dv-facts">
        <div><dt>Elo</dt><dd className="dv-num">{Math.round(profile.elo_rating)}</dd></div>
        <div><dt>Ranked record</dt><dd className="dv-num">{profile.ranked_wins ?? profile.wins}–{profile.ranked_losses ?? profile.losses}</dd></div>
        <div><dt>Sinks</dt><dd className="dv-num">{profile.sinks}</dd></div>
      </dl>
      {rivalry && (
        <div className="dv-list">
          <div className="dv-row"><span className="dv-row-body">You against them</span><span className="dv-num dv-row-value">{rivalry.wins_against}–{rivalry.losses_against}</span></div>
          <div className="dv-row"><span className="dv-row-body">You together</span><span className="dv-num dv-row-value">{rivalry.wins_with}–{rivalry.losses_with}</span></div>
        </div>
      )}
    </section>
  );
}

function DiceSettings({ auth, profile, onSaved }) {
  const savedPhone = profile.phone_number || '';
  const [phone, setPhone] = useState(savedPhone);
  const [wantsTexts, setWantsTexts] = useState(Boolean(profile.sms_notifications_enabled));
  const [confirmingAnonymous, setConfirmingAnonymous] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState('');

  useEffect(() => {
    setPhone(savedPhone);
    setWantsTexts(Boolean(profile.sms_notifications_enabled));
  }, [savedPhone, profile.sms_notifications_enabled]);

  const save = async (changes, doneMessage) => {
    setSaving(true);
    setError(null);
    setMessage('');
    try {
      await diceV2Api.updateMe(auth.token, changes);
      await auth.refreshProfile?.();
      onSaved();
      setMessage(doneMessage);
      return true;
    } catch (failure) {
      setError(failure);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const setAnonymous = async (isAnonymous) => {
    await save({ is_anonymous: isAnonymous }, isAnonymous ? 'You’re playing anonymously.' : 'Your name is showing again.');
    setConfirmingAnonymous(false);
  };

  const toggleTexts = async (enabled) => {
    setWantsTexts(enabled);
    if (!savedPhone) return;
    const ok = await save({ phone_number: savedPhone, sms_notifications_enabled: enabled }, enabled ? 'Texts are on.' : 'Texts are off.');
    if (!ok) setWantsTexts(!enabled);
  };

  const savePhone = (event) => {
    event.preventDefault();
    const normalized = normalizeE164(phone);
    save({ phone_number: normalized, sms_notifications_enabled: Boolean(normalized) && wantsTexts }, normalized ? 'Phone number saved.' : 'Phone number removed.');
  };

  const removePhone = async () => {
    if (await save({ phone_number: '', sms_notifications_enabled: false }, 'Phone number removed. Texts are off.')) {
      setPhone('');
      setWantsTexts(false);
    }
  };

  return (
    <section className="dv-section" aria-label="Settings">
      <h2 className="dv-h2">Settings</h2>
      <div className="dv-stack-sm">
        <ErrorBanner error={error} title="Couldn’t save that" />
        <div className="dv-list">
          <div className="dv-row">
            <div className="dv-row-body">
              <p className="dv-row-title">Play anonymously</p>
              <p className="dv-small">Others see a random animal name. You still see yours.</p>
            </div>
            <Switch
              label="Play anonymously"
              checked={profile.is_anonymous}
              disabled={saving}
              onChange={(next) => (next ? setConfirmingAnonymous(true) : setAnonymous(false))}
            />
          </div>
          <div className="dv-row-group" style={{ borderTop: '1px solid var(--line)' }}>
            <div className="dv-row">
              <div className="dv-row-body">
                <p className="dv-row-title">Text me ranked results</p>
                <p className="dv-small">When a ranked game you played is saved</p>
              </div>
              <Switch label="Text me ranked results" checked={wantsTexts} disabled={saving} onChange={toggleTexts} />
            </div>
            {(wantsTexts || savedPhone) && (
              <form className="dv-phone" onSubmit={savePhone}>
                <input type="tel" inputMode="tel" autoComplete="tel" className="dv-input" aria-label="Phone number" placeholder="Phone number" value={phone} onChange={(event) => setPhone(event.target.value)} />
                {phone === savedPhone && savedPhone
                  ? <button type="button" className="dv-btn dv-btn-tonal" disabled={saving} aria-label="Remove phone number" onClick={removePhone}>Remove</button>
                  : <button type="submit" className="dv-btn dv-btn-primary" disabled={saving || phone === savedPhone}>Save</button>}
              </form>
            )}
          </div>
          <Link to="/account" className="dv-row" style={{ borderTop: '1px solid var(--line)' }}>
            <span className="dv-row-body">
              <span className="dv-row-title block">Name and photo</span>
              <span className="dv-small">Shared across Cozy Commons</span>
            </span>
            <ChevronRight size={20} />
          </Link>
        </div>
        <p role="status" className="dv-note" style={{ paddingLeft: 16 }}>{message}</p>
      </div>
      <ConfirmDialog
        open={confirmingAnonymous}
        title="Play anonymously?"
        message="Rankings, match history and texts will show you as a random animal. Your Elo still counts."
        confirmLabel="Go anonymous"
        busy={saving}
        onCancel={() => setConfirmingAnonymous(false)}
        onConfirm={() => setAnonymous(true)}
      />
    </section>
  );
}

const ODDS_VERDICTS = {
  insufficient_data: (report) => `${report.games} of ${report.minimum_games} games needed. Too early to call.`,
  better: (report) => `Throw-by-throw odds are better over ${report.games} games.`,
  worse: (report) => `Throw-by-throw odds are worse over ${report.games} games.`,
  too_close: (report) => `Too close to call after ${report.games} games.`,
};

function OddsReport({ auth }) {
  const reportQuery = useDiceQuery('games', 'live-odds-report', ({ signal }) => diceV2Api.getLiveOddsReport(auth.token, { signal }));
  const report = reportQuery.data;
  if (!report) return <QueryState query={reportQuery} errorTitle="Couldn’t check the live odds" />;
  return (
    <section className="dv-section" aria-label="Live odds test">
      <h2 className="dv-h2">Live odds test</h2>
      <div className="dv-list">
        <div className="dv-row"><span className="dv-row-body">{ODDS_VERDICTS[report.verdict](report)}</span></div>
        {report.games > 0 && (
          <>
            <div className="dv-row"><span className="dv-row-body">Current odds, average error</span><span className="dv-num dv-row-value">{report.score_only_error.toFixed(3)}</span></div>
            <div className="dv-row"><span className="dv-row-body">Throw by throw, average error</span><span className="dv-num dv-row-value">{report.throw_by_throw_error.toFixed(3)}</span></div>
          </>
        )}
      </div>
      <p className="dv-note" style={{ paddingInline: 16 }}>Lower is better. Counts games where every throw looks recorded: {report.games} of {report.finished_games} so far. Only admins see this.</p>
    </section>
  );
}

function AppLinks({ auth, isOwn, onSwitchClassic }) {
  if (!isOwn) return null;
  return (
    <div className="dv-list">
      <Link to="/dice/demo" className="dv-row"><span className="dv-row-body dv-row-title">Play a demo game</span><ChevronRight size={20} /></Link>
      <button type="button" className="dv-row dv-row-title" onClick={onSwitchClassic}>Switch to classic Dice</button>
      <Link to="/" className="dv-row dv-row-title">Cozy Commons home</Link>
      {auth.user && <button type="button" className="dv-row dv-row-title" onClick={() => auth.signOut()}>Sign out</button>}
    </div>
  );
}

export default function YouPage({ auth, onSwitchClassic }) {
  const { userId } = useParams();
  const isOwn = !userId || userId === auth.user?.id;
  const profileId = userId || auth.user?.id || null;
  const viewer = auth.user?.id || 'anon';

  const profileQuery = useDiceQuery(
    'profiles',
    `profile:${profileId}:${viewer}`,
    ({ signal }) => diceV2Api.getProfile(profileId, auth.token, { signal }),
    { enabled: Boolean(profileId) },
  );
  const gamesQuery = useDiceQuery(
    'games',
    `profile-games:${profileId}:${viewer}`,
    ({ signal }) => diceV2Api.getProfileGames(profileId, 15, auth.token, { signal }),
    { enabled: Boolean(profileId) },
  );

  if (!profileId) {
    if (auth.loading) return null;
    return (
      <div className="dv-stack-md">
        <Empty
          title="Sign in to keep your record"
          message="Your Elo, partners and match history live here."
          action={<button type="button" className="dv-btn dv-btn-primary" onClick={() => auth.signIn()}>Sign in</button>}
        />
        <AppLinks auth={auth} isOwn onSwitchClassic={onSwitchClassic} />
      </div>
    );
  }

  const profile = profileQuery.data
    ? { ...(isOwn ? auth.profile : {}), ...profileQuery.data }
    : (isOwn && auth.profile) || null;
  if (!profile) {
    return <QueryState query={profileQuery} errorTitle={profileQuery.error?.status === 404 ? 'Player not found' : 'Couldn’t load this player'} />;
  }

  const games = gamesQuery.data || [];
  return (
    <div className="dv-stack">
      <ProfileSummary profile={profile} isOwn={isOwn} />
      {isOwn && auth.token && <DiceSettings auth={auth} profile={profile} onSaved={profileQuery.reload} />}
      <section className="dv-section" aria-label="Matches">
        <h2 className="dv-h2">Matches</h2>
        <QueryState query={gamesQuery} errorTitle="Couldn’t load matches" isEmpty={games.length === 0} empty={<Empty title="No matches yet" message={isOwn ? 'Your games show up here once they finish.' : 'They haven’t finished a game yet.'} />}>
          <MatchList games={games} />
        </QueryState>
      </section>
      {isOwn && auth.isAdmin && auth.token && <OddsReport auth={auth} />}
      <AppLinks auth={auth} isOwn={isOwn} onSwitchClassic={onSwitchClassic} />
    </div>
  );
}
