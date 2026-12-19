import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Bell, ExternalLink, LogOut, Shield, Sparkles, Trash2 } from 'lucide-react';
import { diceV2Api, useDiceQuery } from '../client.js';
import {
  ConfirmDialog,
  EmptyCard,
  ErrorBanner,
  LoadingSkeleton,
  PlayerAvatar,
} from '../components/Primitives.jsx';

function normalizeE164(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('+')) {
    return `+${trimmed.slice(1).replace(/\D/g, '')}`;
  }
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return digits ? `+${digits}` : '';
}

export default function YouPage({ auth, onSwitchClassic }) {
  const { userId: paramUserId } = useParams();
  const isOwnView = !paramUserId || paramUserId === auth.user?.id;
  const targetUserId = paramUserId || auth.user?.id || null;

  const [confirmAnon, setConfirmAnon] = useState(false);
  const [savingAnon, setSavingAnon] = useState(false);
  const [phoneInput, setPhoneInput] = useState('');
  const [smsEnabled, setSmsEnabled] = useState(false);
  const [savingSms, setSavingSms] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState('');
  const [settingsErr, setSettingsErr] = useState('');

  const profileQuery = useDiceQuery(
    'profiles',
    `profile:${targetUserId || 'none'}:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getProfile(targetUserId, auth.token, { signal }),
    { enabled: Boolean(targetUserId) },
  );

  const gamesQuery = useDiceQuery(
    'games',
    `profile-games:${targetUserId || 'none'}:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getProfileGames(targetUserId, 15, auth.token, { signal }),
    { enabled: Boolean(targetUserId) },
  );

  const profile = isOwnView ? (profileQuery.data || auth.profile) : profileQuery.data;

  useEffect(() => {
    if (!isOwnView || !profile) return;
    setPhoneInput(profile.phone_number || '');
    setSmsEnabled(Boolean(profile.sms_notifications_enabled));
  }, [isOwnView, profile?.phone_number, profile?.sms_notifications_enabled]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!targetUserId && !auth.loading) {
    return (
      <div className="space-y-4">
        <EmptyCard
          title="Sign in to Cozy Dice"
          message="Track your Elo, duo ratings, match history, and notification preferences."
          action={(
            <button type="button" className="dice-v2-btn dice-v2-btn-primary" onClick={() => auth.signIn()}>
              Sign in
            </button>
          )}
        />
      </div>
    );
  }

  if (profileQuery.loading && !profile) return <LoadingSkeleton rows={3} />;
  if (profileQuery.error && !profile) {
    return (
      <ErrorBanner
        title={profileQuery.error.status === 404 ? 'Player not found' : 'Could not load profile'}
        error={profileQuery.error}
        onRetry={profileQuery.reload}
      />
    );
  }
  if (!profile) return null;

  const toggleAnonymous = async (nextAnon) => {
    if (!auth.token) return;
    setSavingAnon(true);
    setSettingsErr('');
    setSettingsMsg('');
    try {
      await diceV2Api.updateMe(auth.token, { is_anonymous: nextAnon });
      await auth.refreshProfile?.();
      profileQuery.reload();
      setSettingsMsg(nextAnon ? 'Anonymous play enabled.' : 'Anonymous play disabled.');
    } catch (err) {
      setSettingsErr(err.message || 'Could not update anonymity setting.');
    } finally {
      setSavingAnon(false);
      setConfirmAnon(false);
    }
  };

  const saveSms = async (e) => {
    e.preventDefault();
    if (!auth.token) return;
    setSavingSms(true);
    setSettingsErr('');
    setSettingsMsg('');
    try {
      const normalized = normalizeE164(phoneInput);
      await diceV2Api.updateMe(auth.token, {
        phone_number: normalized,
        sms_notifications_enabled: normalized ? smsEnabled : false,
      });
      await auth.refreshProfile?.();
      profileQuery.reload();
      setSettingsMsg(normalized ? 'Notification settings saved.' : 'Phone number cleared.');
    } catch (err) {
      setSettingsErr(err.message || 'Could not save SMS settings.');
    } finally {
      setSavingSms(false);
    }
  };

  const clearPhone = async () => {
    if (!auth.token) return;
    setSavingSms(true);
    setSettingsErr('');
    setSettingsMsg('');
    try {
      await diceV2Api.updateMe(auth.token, {
        phone_number: '',
        sms_notifications_enabled: false,
      });
      setPhoneInput('');
      setSmsEnabled(false);
      await auth.refreshProfile?.();
      profileQuery.reload();
      setSettingsMsg('Phone number cleared and SMS alerts turned off.');
    } catch (err) {
      setSettingsErr(err.message || 'Could not clear phone number.');
    } finally {
      setSavingSms(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Profile Hero */}
      <section className="dice-v2-card p-5 space-y-4">
        <div className="flex items-center gap-3.5">
          <PlayerAvatar name={profile.display_name} url={profile.avatar_url} size={56} />
          <div className="min-w-0">
            <h1 className="dice-v2-display text-3xl truncate">{profile.display_name}</h1>
            <p className="text-xs mt-0.5" style={{ color: 'var(--dice-ink-secondary)' }}>
              {profile.is_anonymous ? 'Playing anonymously · ' : ''}
              {profile.games_played} games played
            </p>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2.5">
          <div className="rounded-xl p-3 text-center" style={{ background: 'var(--dice-bg)' }}>
            <p className="dice-v2-label">Elo</p>
            <p className="dice-v2-display text-2xl dice-v2-mono mt-0.5">{Math.round(profile.elo_rating)}</p>
          </div>
          <div className="rounded-xl p-3 text-center" style={{ background: 'var(--dice-bg)' }}>
            <p className="dice-v2-label">Record</p>
            <p className="dice-v2-display text-2xl dice-v2-mono mt-0.5">
              {profile.ranked_wins ?? profile.wins}–{profile.ranked_losses ?? profile.losses}
            </p>
          </div>
          <div className="rounded-xl p-3 text-center" style={{ background: 'var(--dice-bg)' }}>
            <p className="dice-v2-label">Sinks</p>
            <p className="dice-v2-display text-2xl dice-v2-mono mt-0.5">{profile.sinks}</p>
          </div>
        </div>

        {!isOwnView && profile.head_to_head && (
          <div className="rounded-xl p-3 text-sm" style={{ background: 'var(--dice-sky-soft)' }}>
            <span className="font-semibold">Head-to-head: </span>
            <span className="dice-v2-mono">
              {profile.head_to_head.wins_against}W–{profile.head_to_head.losses_against}L against ·{' '}
              {profile.head_to_head.wins_with}W–{profile.head_to_head.losses_with}L together
            </span>
          </div>
        )}
      </section>

      {/* Unified Dice Settings (Owner Only) */}
      {isOwnView && auth.token && (
        <section className="dice-v2-card p-5 space-y-5" aria-label="Dice settings">
          <div>
            <p className="dice-v2-label">Settings</p>
            <h2 className="dice-v2-display text-2xl mt-0.5">Privacy & Alerts</h2>
          </div>

          {settingsErr && <ErrorBanner error={settingsErr} />}
          {settingsMsg && (
            <p
              role="status"
              className="text-sm font-medium rounded-xl px-3.5 py-2.5"
              style={{ background: 'var(--dice-green-soft)', color: 'var(--dice-green)' }}
            >
              {settingsMsg}
            </p>
          )}

          {/* Anonymous Play */}
          <div
            className="flex items-start justify-between gap-3 pb-4"
            style={{ borderBottom: '1px solid var(--dice-border)' }}
          >
            <div className="min-w-0">
              <p className="text-sm font-bold flex items-center gap-1.5">
                <Shield className="w-4 h-4" style={{ color: 'var(--dice-sky)' }} />
                Play anonymously
              </p>
              <p className="text-xs mt-1 leading-relaxed" style={{ color: 'var(--dice-ink-secondary)' }}>
                Show as a reshuffled “Anonymous Animal” on leaderboards, game history, and SMS alerts. You still see your own name.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(profile.is_anonymous)}
              disabled={savingAnon}
              onClick={() => (profile.is_anonymous ? toggleAnonymous(false) : setConfirmAnon(true))}
              className={`dice-v2-btn shrink-0 ${profile.is_anonymous ? 'dice-v2-btn-primary' : 'dice-v2-btn-secondary'}`}
              style={{ minHeight: 38, padding: '0 14px', fontSize: 13 }}
            >
              {profile.is_anonymous ? 'On' : 'Off'}
            </button>
          </div>

          {/* SMS Notifications */}
          <form className="space-y-3 pb-4" style={{ borderBottom: '1px solid var(--dice-border)' }} onSubmit={saveSms}>
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-bold flex items-center gap-1.5">
                <Bell className="w-4 h-4" style={{ color: 'var(--dice-clay)' }} />
                Ranked result texts
              </p>
              <label className="flex items-center gap-2 text-sm font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={smsEnabled}
                  onChange={(e) => setSmsEnabled(e.target.checked)}
                  className="w-5 h-5 accent-[#B0512E]"
                />
                Enabled
              </label>
            </div>

            <div className="flex gap-2">
              <input
                type="tel"
                inputMode="tel"
                className="dice-v2-input flex-1"
                placeholder="+14155551234"
                value={phoneInput}
                onChange={(e) => setPhoneInput(e.target.value)}
              />
              {profile.phone_number && (
                <button
                  type="button"
                  aria-label="Clear phone number"
                  disabled={savingSms}
                  onClick={clearPhone}
                  className="dice-v2-btn dice-v2-btn-secondary shrink-0"
                  style={{ width: 44, padding: 0 }}
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
            </div>

            <button
              type="submit"
              disabled={savingSms}
              className="dice-v2-btn dice-v2-btn-primary w-full"
            >
              {savingSms ? 'Saving…' : 'Save alert settings'}
            </button>
          </form>

          {/* Canonical Commons Account Identity Link */}
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-bold">Display name & photo</p>
              <p className="text-xs mt-0.5" style={{ color: 'var(--dice-ink-secondary)' }}>
                Managed in your shared Commons Account profile.
              </p>
            </div>
            <Link
              to="/account"
              className="dice-v2-btn dice-v2-btn-secondary shrink-0"
              style={{ minHeight: 38, padding: '0 12px', fontSize: 13 }}
            >
              Account
              <ExternalLink className="w-3.5 h-3.5" />
            </Link>
          </div>
        </section>
      )}

      {/* Admin Tools */}
      {isOwnView && (auth.isAdmin || import.meta.env.VITE_DICE_LOCAL_HARNESS === 'true') && (
        <section className="dice-v2-card p-4 space-y-3" aria-label="Admin tools">
          <p className="dice-v2-label">Admin & Demo</p>
          <div className="grid grid-cols-2 gap-2.5">
            <Link to="/dice/demo" className="dice-v2-btn dice-v2-btn-primary w-full">
              <Sparkles className="w-4 h-4" />
              Throwaway Demo
            </Link>
            <button
              type="button"
              onClick={onSwitchClassic}
              className="dice-v2-btn dice-v2-btn-secondary w-full"
            >
              Classic Dice UI
            </button>
          </div>
        </section>
      )}

      {/* Recent Games */}
      <section className="space-y-2.5">
        <h2 className="dice-v2-label">Recent Matches</h2>
        {gamesQuery.error && <ErrorBanner error={gamesQuery.error} onRetry={gamesQuery.reload} />}
        {gamesQuery.loading && !gamesQuery.data ? (
          <LoadingSkeleton rows={2} />
        ) : (gamesQuery.data || []).length === 0 ? (
          <EmptyCard title="No matches yet" message="Completed games will show up here." />
        ) : (
          <div className="space-y-2">
            {(gamesQuery.data || []).map((game) => {
              const t1 = (game.players || []).filter((p) => p.team === 1).map((p) => p.display_name).join(' & ');
              const t2 = (game.players || []).filter((p) => p.team === 2).map((p) => p.display_name).join(' & ');
              return (
                <Link key={game.id} to={`/dice/game/${game.id}`} className="dice-v2-card p-3.5 block">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
                    <p className="text-sm font-semibold truncate">{t1}</p>
                    <p className="dice-v2-display text-2xl dice-v2-mono">{game.team1_score}–{game.team2_score}</p>
                    <p className="text-sm font-semibold text-right truncate">{t2}</p>
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </section>

      {isOwnView && auth.user && (
        <button
          type="button"
          onClick={() => auth.signOut()}
          className="dice-v2-btn dice-v2-btn-ghost w-full"
          style={{ border: '1px solid var(--dice-border)' }}
        >
          <LogOut className="w-4 h-4" />
          Sign out
        </button>
      )}

      <ConfirmDialog
        open={confirmAnon}
        title="Enable anonymous play?"
        message="Other players will see you as a reshuffled Anonymous Animal on leaderboards, history, and SMS alerts. Your ratings still count."
        confirmLabel="Turn on"
        busy={savingAnon}
        onCancel={() => setConfirmAnon(false)}
        onConfirm={() => toggleAnonymous(true)}
      />
    </div>
  );
}
