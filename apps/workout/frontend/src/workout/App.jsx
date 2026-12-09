import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import SessionBuilder from "./SessionBuilder";
import ExerciseLibrary from "./ExerciseLibrary";
import Calendar from "./Calendar";
import ActiveWorkoutFlow from "./ActiveWorkoutFlow";
import {
  getActiveWorkoutSession,
  saveActiveWorkoutSession,
  getWorkoutProfileSettings as getWorkoutProfileSettingsApi,
  updateWorkoutProfileSettings as updateWorkoutProfileSettingsApi,
} from "./api";
import {
  getWorkoutProfileSettings as getLocalWorkoutProfileSettings,
  replaceWorkoutProfileSettings,
  getJayceeMode,
  setJayceeMode as persistJayceeMode,
  getDarkMode,
  setDarkMode as persistDarkMode,
  MUSCLE_GROUPS,
  DEFAULT_WEEKLY_SET_TARGETS,
} from "./store";
import {
  loadCurrentSessionSnapshot,
  saveCurrentSessionSnapshot,
  toActiveSessionPersistencePayload,
  toCurrentSessionSnapshot,
} from "./sessionPersistence";
import {
  canonicalSessionFromGeneratedPreview,
  createCanonicalSession,
  legacyActiveSessionFromCanonicalSession,
} from "./sessionModel";

import WorkoutAuthPrompt from "./WorkoutAuthPrompt";
import { Button } from "../components/jk/Button";
import { StatusMessage } from "../components/jk/StatusMessage";
import "./workout-theme.css";

const TABS = [
  { id: "builder", label: "Session" },
  { id: "library", label: "Library" },
  { id: "calendar", label: "Calendar" },
  { id: "profile", label: "Profile" },
];

function tabIcon(tabId) {
  if (tabId === "builder") return "⚡";
  if (tabId === "calendar") return "🗓️";
  if (tabId === "library") return "☰";
  return "👤";
}

function generateSessionId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `session-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function toActiveSession(builderSession) {
  if (!builderSession) return null;
  const canonicalSession = Array.isArray(builderSession.groups) && builderSession.groups.length
    ? createCanonicalSession({
        ...builderSession,
        id: builderSession.id || builderSession.sessionId || generateSessionId(),
      })
    : canonicalSessionFromGeneratedPreview({
        ...builderSession,
        id: builderSession.id || builderSession.sessionId || generateSessionId(),
      });
  const activeSession = legacyActiveSessionFromCanonicalSession(canonicalSession);

  return activeSession?.blocks?.length
    ? {
        ...activeSession,
        source: canonicalSession.source,
        groups: canonicalSession.groups,
        startTime: canonicalSession.startTime,
      }
    : null;
}
function toLocalProfileSettings(apiSettings) {
  const payload = apiSettings && typeof apiSettings === "object" ? apiSettings : {};
  return {
    workingTimePerSetSeconds: Number(payload.working_time_per_set_seconds) || 90,
    weeklySetTargets: payload.weekly_set_targets,
  };
}

function toApiProfileSettings(localSettings) {
  return {
    working_time_per_set_seconds: localSettings.workingTimePerSetSeconds,
    weekly_set_targets: localSettings.weeklySetTargets,
  };
}

function draftFromSettings(settings) {
  const weeklySetTargets = {};
  for (const muscleGroup of MUSCLE_GROUPS) {
    weeklySetTargets[muscleGroup] = String(
      settings.weeklySetTargets?.[muscleGroup] ?? DEFAULT_WEEKLY_SET_TARGETS[muscleGroup],
    );
  }
  return {
    workingTimePerSetSeconds: String(settings.workingTimePerSetSeconds ?? 90),
    weeklySetTargets,
  };
}

function parseDraftSettings(draft) {
  const working = Number(draft.workingTimePerSetSeconds);

  if (!Number.isFinite(working) || working <= 0) {
    return { value: null, error: "Working time must be a positive number." };
  }

  const weeklySetTargets = {};
  for (const muscleGroup of MUSCLE_GROUPS) {
    const target = Number(draft.weeklySetTargets?.[muscleGroup]);
    if (!Number.isFinite(target) || target <= 0) {
      return { value: null, error: `${muscleGroup} target must be a positive number.` };
    }
    weeklySetTargets[muscleGroup] = Math.round(target);
  }

  return {
    value: {
      workingTimePerSetSeconds: Math.round(working),
      weeklySetTargets,
    },
    error: null,
  };
}

function Switch({ checked, onChange, onColor = "var(--ink-950)", ariaLabel }) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={ariaLabel}
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="inline-flex items-center gap-2.5 cursor-pointer select-none border-0 bg-transparent p-0"
    >
      <span
        className="relative h-[22px] w-10 shrink-0 rounded-full transition-colors"
        style={{ background: checked ? onColor : "var(--neutral-300)" }}
      >
        <span
          className="absolute top-[2px] h-[18px] w-[18px] rounded-full bg-white shadow-[var(--shadow-sm)] transition-[left]"
          style={{ left: checked ? 20 : 2 }}
        />
      </span>
    </button>
  );
}

function ProfileTab({
  user,
  authLoading,
  onSignIn,
  profileSettingsVersion,
  onProfileSettingsSaved,
  jayceeMode,
  onToggleJayceeMode,
  darkMode,
  onToggleDarkMode,
}) {
  const avatarUrl = user?.user_metadata?.avatar_url || user?.user_metadata?.picture || null;
  const displayName = user?.user_metadata?.name || user?.user_metadata?.full_name || user?.email || "User";
  const [draftSettings, setDraftSettings] = useState(() =>
    draftFromSettings(getLocalWorkoutProfileSettings()),
  );
  const [saveStatus, setSaveStatus] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraftSettings(draftFromSettings(getLocalWorkoutProfileSettings()));
    setSaveStatus("");
  }, [profileSettingsVersion, user?.id]);

  const parsedDraft = useMemo(() => parseDraftSettings(draftSettings), [draftSettings]);

  const handleMuscleTargetChange = useCallback((muscleGroup, value) => {
    setDraftSettings((prev) => ({
      ...prev,
      weeklySetTargets: { ...prev.weeklySetTargets, [muscleGroup]: value },
    }));
  }, []);

  const handleSaveProfileSettings = useCallback(async () => {
    if (!parsedDraft.value) return;

    const normalized = replaceWorkoutProfileSettings(parsedDraft.value);
    setDraftSettings(draftFromSettings(normalized));

    setSaving(true);
    setSaveStatus("");
    try {
      const response = await updateWorkoutProfileSettingsApi(toApiProfileSettings(normalized));
      const persisted = replaceWorkoutProfileSettings(toLocalProfileSettings(response));
      setDraftSettings(draftFromSettings(persisted));
      setSaveStatus("Saved to your workout profile.");
    } catch (error) {
      console.warn("Workout profile settings saved locally; remote sync failed.", error);
      setSaveStatus("Saved locally. Cloud sync pending.");
    } finally {
      setSaving(false);
      onProfileSettingsSaved();
    }
  }, [onProfileSettingsSaved, parsedDraft.value]);

  if (authLoading) {
    return <StatusMessage>Checking sign-in…</StatusMessage>;
  }

  if (!user) {
    return (
      <WorkoutAuthPrompt
        onSignIn={onSignIn}
      />
    );
  }

  return (
    <div className="space-y-3">
      <div className="rounded-[14px] border border-[var(--neutral-200)] bg-[var(--neutral-50)] p-4 flex items-center gap-3">
        {avatarUrl ? (
          <img src={avatarUrl} alt="Profile avatar" className="h-14 w-14 rounded-full border border-[var(--neutral-300)]" />
        ) : (
          <div className="h-14 w-14 rounded-full border border-[var(--neutral-300)] bg-[var(--neutral-100)] text-[var(--neutral-600)] flex items-center justify-center text-[20px] font-semibold">
            {displayName.charAt(0).toUpperCase()}
          </div>
        )}
        <div className="min-w-0">
          <p className="text-[15px] font-semibold text-[var(--neutral-800)] truncate">{displayName}</p>
          <p className="text-[12px] text-[var(--neutral-600)] truncate">{user.email || "Signed in with Google"}</p>
        </div>
      </div>
      <div className="rounded-[14px] border border-[var(--neutral-200)] bg-[var(--neutral-50)] p-4 space-y-3">
        <div>
          <p className="text-[14px] font-semibold text-[var(--neutral-800)]">Workout profile settings</p>
          <p className="text-[12px] text-[var(--neutral-600)]">Used for session time estimation and weekly volume targets.</p>
        </div>

        <label className="block">
          <span className="text-[12px] text-[var(--neutral-600)]">Working time per set (seconds)</span>
          <input
            type="number"
            min={1}
            value={draftSettings.workingTimePerSetSeconds}
            onChange={(event) => setDraftSettings((prev) => ({
              ...prev,
              workingTimePerSetSeconds: event.target.value,
            }))}
            className="mt-1 w-full h-10 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 text-[14px] text-[var(--neutral-800)] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
          />
        </label>

        <div>
          <p className="text-[12px] font-medium text-[var(--neutral-700)]">Target sets per week</p>
          <p className="text-[11px] text-[var(--neutral-600)]">Weekly goals count working sets toward each exercise’s main focus. The planner accounts for muscle overlap and recovery, and usually focuses on two groups per workout. Goals are guides, not exact quotas.</p>
          <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2">
            {MUSCLE_GROUPS.map((muscleGroup) => (
              <label key={muscleGroup} className="block">
                <span className="text-[11px] text-[var(--neutral-600)]">{muscleGroup}</span>
                <input
                  type="number"
                  min={1}
                  value={draftSettings.weeklySetTargets?.[muscleGroup] ?? ""}
                  onChange={(event) => handleMuscleTargetChange(muscleGroup, event.target.value)}
                  className="mt-1 w-full h-9 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 text-[13px] text-[var(--neutral-800)] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
                />
              </label>
            ))}
          </div>
        </div>

        {parsedDraft.error && (
          <StatusMessage tone="danger">{parsedDraft.error}</StatusMessage>
        )}
        {!parsedDraft.error && saveStatus && (
          <StatusMessage tone="neutral">{saveStatus}</StatusMessage>
        )}

        <Button
          disabled={saving || Boolean(parsedDraft.error)}
          onClick={handleSaveProfileSettings}
          className="w-full"
        >
          {saving ? "Saving…" : "Save settings"}
        </Button>
      </div>

      <div className="rounded-[14px] border border-[var(--neutral-200)] bg-[var(--neutral-50)] p-4 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[14px] font-semibold text-[var(--neutral-800)]">Dark mode</p>
          <p className="text-[12px] text-[var(--neutral-600)]">Switches the workout app to the design system's dark palette.</p>
        </div>
        <Switch checked={darkMode} onChange={onToggleDarkMode} ariaLabel="Toggle dark mode" />
      </div>

      <div className="rounded-[14px] border border-[var(--neutral-200)] bg-[var(--neutral-50)] p-4 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[14px] font-semibold text-[var(--neutral-800)]">Jaycee mode</p>
          <p className="text-[12px] text-[var(--neutral-600)]">Recolors accents with the design system's blossom pink.</p>
        </div>
        <Switch
          checked={jayceeMode}
          onChange={onToggleJayceeMode}
          onColor="var(--accent-blossom-deep)"
          ariaLabel="Toggle Jaycee mode"
        />
      </div>
    </div>
  );
}

export default function WorkoutApp({ user, authLoading = false }) {

  const [activeTab, setActiveTab] = useState("builder");
  const [activeSession, setActiveSession] = useState(null);
  const [restoringSession, setRestoringSession] = useState(false);
  const [profileSettingsVersion, setProfileSettingsVersion] = useState(0);
  const [jayceeMode, setJayceeModeState] = useState(() => getJayceeMode());
  const [darkMode, setDarkModeState] = useState(() => getDarkMode());
  const hasActiveSession = Boolean(activeSession);
  const isAuthenticated = Boolean(user);
  const activeSessionRef = useRef(activeSession);

  useEffect(() => {
    activeSessionRef.current = activeSession;
  }, [activeSession]);

  useEffect(() => {
    let cancelled = false;
    function syncSnapshotToRemote(sessionSnapshot) {
      const payload = toActiveSessionPersistencePayload(sessionSnapshot, sessionSnapshot?.resumeProgress);
      if (!payload) return;
      void saveActiveWorkoutSession(payload).catch((error) => {
        console.warn("Failed to flush active workout snapshot to backend.", error);
      });
    }
    function reconcileSnapshot(sessionSnapshot) {
      return saveCurrentSessionSnapshot(sessionSnapshot, sessionSnapshot?.resumeProgress) || sessionSnapshot;
    }

    function restoreFromLocalStorage(navigate = true) {
      const localSession = loadCurrentSessionSnapshot();
      if (!localSession) return false;
      const reconciledSession = reconcileSnapshot(localSession);
      if (!cancelled) {
        setActiveSession(reconciledSession);
        if (navigate) setActiveTab("builder");
      }
      syncSnapshotToRemote(reconciledSession);
      return true;
    }

    function handleVisibilityRestore() {
      if (!isAuthenticated || cancelled) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (activeSessionRef.current?.id) return;
      restoreFromLocalStorage(false);
    }

    async function restoreActiveSession() {
      if (!isAuthenticated) {
        setActiveSession(null);
        setRestoringSession(false);
        return;
      }
      setRestoringSession(true);
      if (restoreFromLocalStorage()) {
        if (!cancelled) setRestoringSession(false);
        return;
      }
      try {
        const active = await getActiveWorkoutSession();
        if (cancelled) return;
        const hasRestorableSession = active?.session?.groups?.length || active?.session?.blocks?.length;
        if (active?.session_id && hasRestorableSession) {
          const restoredSession = toCurrentSessionSnapshot({
            ...active.session,
            id: active.session_id,
            resumeProgress: active.progress || {},
            updatedAt: active.updated_at || null,
          });
          if (restoredSession) {
            const reconciledSession = reconcileSnapshot(restoredSession);
            setActiveSession(reconciledSession);
            setActiveTab("builder");
          }
        }
      } catch (error) {
        if (!cancelled) {
          console.warn("Failed to restore active workout session.", error);
        }
      } finally {
        if (!cancelled) {
          setRestoringSession(false);
        }
      }
    }

    restoreActiveSession();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityRestore);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleVisibilityRestore);
    }
    return () => {
      cancelled = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityRestore);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleVisibilityRestore);
      }
    };
  }, [isAuthenticated]);
  useEffect(() => {
    let cancelled = false;

    async function syncProfileSettings() {
      if (!isAuthenticated) return;
      try {
        const profileSettings = await getWorkoutProfileSettingsApi();
        if (cancelled) return;
        replaceWorkoutProfileSettings(toLocalProfileSettings(profileSettings));
        setProfileSettingsVersion((version) => version + 1);
      } catch (error) {
        if (!cancelled) {
          console.warn("Failed to sync workout profile settings.", error);
        }
      }
    }

    syncProfileSettings();
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated]);

  const handleProfileSettingsSaved = useCallback(() => {
    setProfileSettingsVersion((version) => version + 1);
  }, []);

  const handleToggleJayceeMode = useCallback((enabled) => {
    setJayceeModeState(persistJayceeMode(enabled));
  }, []);

  const handleToggleDarkMode = useCallback((enabled) => {
    setDarkModeState(persistDarkMode(enabled));
  }, []);

  const handleSignIn = async () => {
    window.location.reload();
  };

  return (
    <div
      className={`jk-workout h-[100dvh] w-full max-w-full bg-[var(--paper-50)] text-[var(--neutral-800)] flex flex-col overflow-hidden overscroll-x-none ${jayceeMode ? 'jaycee-mode' : ''}`}
      data-theme={darkMode ? 'dark' : 'light'}
    >
      <main className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden overscroll-y-contain p-3 [-webkit-overflow-scrolling:touch]">
        <div className="mx-auto h-full w-full max-w-[480px]">
          {hasActiveSession && (
            <div className={activeTab === "builder" ? "h-full block" : "hidden"}>
              <ActiveWorkoutFlow
                key={`${activeSession.id}:${activeSession.resumeProgress?.startedAt || ""}`}
                session={activeSession}
                onExit={() => setActiveSession(null)}
              />
            </div>
          )}
          {!hasActiveSession && activeTab === "builder" && authLoading && (
            <StatusMessage>Checking sign-in…</StatusMessage>
          )}
          {!hasActiveSession && activeTab === "builder" && !authLoading && !isAuthenticated && (
            <WorkoutAuthPrompt
              onSignIn={handleSignIn}
            />
          )}
          {!hasActiveSession && activeTab === "builder" && !authLoading && isAuthenticated && restoringSession && (
            <StatusMessage>Restoring current session…</StatusMessage>
          )}
          {!hasActiveSession && activeTab === "builder" && !authLoading && isAuthenticated && !restoringSession && (
            <SessionBuilder
              onStartSession={(session) => {
                const nextSession = toCurrentSessionSnapshot(toActiveSession(session));
                if (!nextSession) return;
                const reconciledSession = saveCurrentSessionSnapshot(nextSession, nextSession?.resumeProgress) || nextSession;
                setActiveSession(reconciledSession);
                const payload = toActiveSessionPersistencePayload(reconciledSession, reconciledSession?.resumeProgress);
                if (payload) {
                  void saveActiveWorkoutSession(payload).catch((error) => {
                    console.warn("Failed to persist new active workout session.", error);
                  });
                }
              }}
              profileSettingsVersion={profileSettingsVersion}
            />
          )}

          {activeTab === "library" && authLoading && <StatusMessage>Checking sign-in…</StatusMessage>}
          {activeTab === "library" && !authLoading && !isAuthenticated && (
            <WorkoutAuthPrompt
              onSignIn={handleSignIn}
            />
          )}
          {activeTab === "library" && !authLoading && isAuthenticated && <ExerciseLibrary />}

          {activeTab === "calendar" && authLoading && <StatusMessage>Checking sign-in…</StatusMessage>}
          {activeTab === "calendar" && !authLoading && !isAuthenticated && (
            <WorkoutAuthPrompt
              onSignIn={handleSignIn}
            />
          )}
          {activeTab === "calendar" && !authLoading && isAuthenticated && <Calendar />}

          {activeTab === "profile" && (
            <ProfileTab
              user={user}
              authLoading={authLoading}
              onSignIn={handleSignIn}
              profileSettingsVersion={profileSettingsVersion}
              onProfileSettingsSaved={handleProfileSettingsSaved}
              jayceeMode={jayceeMode}
              onToggleJayceeMode={handleToggleJayceeMode}
              darkMode={darkMode}
              onToggleDarkMode={handleToggleDarkMode}
            />
          )}
        </div>
      </main>

      <nav className="shrink-0 border-t border-[var(--neutral-200)] bg-[var(--paper-50)] pb-[calc(env(safe-area-inset-bottom)+0.35rem)]">
        <div className="mx-auto grid w-full max-w-[480px] grid-cols-4 gap-1 px-1">
          {TABS.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                aria-current={isActive ? "page" : undefined}
                className={`py-2 text-center cursor-pointer transition-colors border-t-2 ${
                  isActive ? "border-[var(--accent-moss)] text-[var(--neutral-800)]" : "border-transparent text-[var(--neutral-500)] hover:bg-[var(--neutral-100)]"
                }`}
              >
                <div className="text-[13px]">{tabIcon(tab.id)}</div>
                <div className={`jk-mono-label text-[10px] ${isActive ? "font-semibold" : ""}`}>{tab.label}</div>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
