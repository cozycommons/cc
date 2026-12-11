import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, CalendarDays, Dumbbell, UserRound } from "lucide-react";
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
import { Button } from "../components/ui/button";
import { Card, CardTitle } from "../components/ui/card";
import { Field, TextInput } from "../components/ui/input";
import { StatusMessage } from "../components/ui/status-message";
import { Switch } from "../components/ui/switch";
import "./workout-theme.css";

const TABS = [
  { id: "builder", label: "Session", Icon: Dumbbell },
  { id: "library", label: "Library", Icon: BookOpen },
  { id: "calendar", label: "Calendar", Icon: CalendarDays },
  { id: "profile", label: "Profile", Icon: UserRound },
];

function generateSessionId() {
  return crypto.randomUUID();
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
  const errors = {};
  if (!Number.isFinite(working) || working < 1) {
    errors.workingTimePerSetSeconds = "Enter at least 1 second.";
  }

  const weeklySetTargets = {};
  for (const muscleGroup of MUSCLE_GROUPS) {
    const target = Number(draft.weeklySetTargets?.[muscleGroup]);
    if (!Number.isFinite(target) || target < 1) {
      errors[muscleGroup] = "Enter at least 1 set.";
    }
    weeklySetTargets[muscleGroup] = Math.round(target);
  }

  return {
    value: Object.keys(errors).length ? null : {
      workingTimePerSetSeconds: Math.round(working),
      weeklySetTargets,
    },
    errors,
  };
}

function ProfileNumberField({ name, label, value, onValueChange, error }) {
  return (
    <Field name={name} label={label} error={error}>
      <TextInput
        type="number"
        inputMode="numeric"
        min={1}
        step="any"
        value={value}
        onValueChange={onValueChange}
        className="tabular-nums"
      />
    </Field>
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
  const [saveStatus, setSaveStatus] = useState(null);
  const [attemptedSave, setAttemptedSave] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraftSettings(draftFromSettings(getLocalWorkoutProfileSettings()));
  }, [profileSettingsVersion, user?.id]);

  const { value, errors } = useMemo(() => parseDraftSettings(draftSettings), [draftSettings]);
  const visibleErrors = attemptedSave ? errors : {};

  const handleMuscleTargetChange = useCallback((muscleGroup, value) => {
    setDraftSettings((prev) => ({
      ...prev,
      weeklySetTargets: { ...prev.weeklySetTargets, [muscleGroup]: value },
    }));
  }, []);

  const handleSaveProfileSettings = async (event) => {
    event.preventDefault();
    if (saving) return;
    setSaveStatus(null);
    if (!value) {
      setAttemptedSave(true);
      event.currentTarget.elements.namedItem(Object.keys(errors)[0])?.focus();
      return;
    }

    setAttemptedSave(false);
    const normalized = replaceWorkoutProfileSettings(value);
    setDraftSettings(draftFromSettings(normalized));

    setSaving(true);
    try {
      const response = await updateWorkoutProfileSettingsApi(toApiProfileSettings(normalized));
      const persisted = replaceWorkoutProfileSettings(toLocalProfileSettings(response));
      setDraftSettings(draftFromSettings(persisted));
      setSaveStatus({ tone: "success", text: "Saved to your workout profile." });
    } catch (error) {
      console.warn("Workout profile settings saved locally; remote sync failed.", error);
      setSaveStatus({ tone: "warning", text: "Saved locally. Cloud sync pending." });
    } finally {
      setSaving(false);
      onProfileSettingsSaved();
    }
  };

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
      <h1 className="jk-display text-[32px] leading-none">Profile</h1>
      <Card>
        <div className="flex items-center gap-3">
          {avatarUrl ? (
            <img src={avatarUrl} alt="" className="size-14 shrink-0 rounded-full border border-border" />
          ) : (
            <span aria-hidden="true" className="grid size-14 shrink-0 place-items-center rounded-full border border-border bg-muted text-xl font-semibold">
              {displayName.charAt(0).toUpperCase()}
            </span>
          )}
          <div className="min-w-0">
            <p className="font-semibold break-words">{displayName}</p>
            {user.email && user.email !== displayName && (
              <p className="text-sm break-words text-muted-foreground">{user.email}</p>
            )}
          </div>
        </div>
      </Card>

      <Card>
        <CardTitle>Workout settings</CardTitle>
        <form noValidate onSubmit={handleSaveProfileSettings} className="grid gap-4">
          <ProfileNumberField
            name="workingTimePerSetSeconds"
            label="Working time per set (seconds)"
            value={draftSettings.workingTimePerSetSeconds}
            onValueChange={(next) => setDraftSettings((prev) => ({ ...prev, workingTimePerSetSeconds: next }))}
            error={visibleErrors.workingTimePerSetSeconds}
          />
          <fieldset aria-describedby="weekly-target-description" className="min-w-0">
            <legend className="font-semibold">Target sets per week</legend>
            <p id="weekly-target-description" className="mt-1 text-sm text-muted-foreground">
              Working sets count toward each exercise's main muscle group.
            </p>
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
              {MUSCLE_GROUPS.map((muscleGroup) => (
                <ProfileNumberField
                  key={muscleGroup}
                  name={muscleGroup}
                  label={muscleGroup}
                  value={draftSettings.weeklySetTargets[muscleGroup] ?? ""}
                  onValueChange={(next) => handleMuscleTargetChange(muscleGroup, next)}
                  error={visibleErrors[muscleGroup]}
                />
              ))}
            </div>
          </fieldset>
          {saveStatus && <StatusMessage tone={saveStatus.tone} live>{saveStatus.text}</StatusMessage>}
          <Button type="submit" disabled={saving} focusableWhenDisabled className="w-full">
            {saving ? "Saving…" : "Save settings"}
          </Button>
        </form>
      </Card>

      <Card className="gap-1!">
        <CardTitle>Appearance</CardTitle>
        <label className="flex cursor-pointer items-center justify-between gap-3 font-semibold">
          Dark mode
          <Switch checked={darkMode} onCheckedChange={onToggleDarkMode} />
        </label>
        <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-border pt-1 font-semibold">
          Jaycee mode
          <Switch checked={jayceeMode} onCheckedChange={onToggleJayceeMode} />
        </label>
      </Card>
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
  const theme = darkMode ? "dark" : "light";
  const palette = jayceeMode ? "jaycee" : "default";
  const wideTab = activeTab === "library" || activeTab === "calendar";

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.dataset.palette = palette;

    const surfacePage = getComputedStyle(root).getPropertyValue("--surface-page").trim();
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      meta.content = surfacePage;
    }
  }, [theme, palette]);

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
      className={`jk-workout flex h-[100dvh] w-full flex-col overflow-hidden overscroll-x-none bg-background text-foreground ${jayceeMode ? "jaycee-mode" : ""}`}
      data-theme={theme}
      data-palette={palette}
    >
      <a href="#workout-main" className="jk-skip-link">Skip to content</a>
      <main id="workout-main" tabIndex={-1} className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain p-3">
        <div className={`mx-auto h-full w-full ${wideTab ? "max-w-[880px]" : "max-w-[540px]"}`}>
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
              key={user?.id}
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

      <nav aria-label="Primary" className="shrink-0 border-t border-border bg-card px-2 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]">
        <div className="mx-auto grid w-full max-w-[540px] grid-cols-4 gap-1">
          {TABS.map(({ id, label, Icon }) => {
            const isActive = activeTab === id;
            return (
              <Button
                key={id}
                type="button"
                variant="ghost"
                onClick={() => setActiveTab(id)}
                aria-current={isActive ? "page" : undefined}
                className="min-w-0 flex-col gap-0.5! rounded-xl px-1! py-1 text-xs! text-muted-foreground aria-[current=page]:bg-accent aria-[current=page]:text-accent-foreground"
              >
                <span className="relative">
                  <Icon className="size-[18px]" aria-hidden="true" />
                  {id === "builder" && hasActiveSession && !isActive && (
                    <span className="absolute -end-1.5 -top-0.5 size-1.5 rounded-full bg-[var(--accent-moss)]" aria-hidden="true" />
                  )}
                </span>
                {label}
              </Button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
