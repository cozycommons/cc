import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  getRankedExercises, getSelectableExercises,
} from "./api";
import { ArrowLeftRight, Play, Plus, X } from "lucide-react";
import { Badge } from "../components/ui/badge.jsx";
import { Button, IconButton } from "../components/ui/button.jsx";
import { Card } from "../components/ui/card.jsx";
import { SearchInput } from "../components/ui/input.jsx";
import { SegmentedControl, SegmentedControlItem } from "../components/ui/segmented-control.jsx";
import { StatusMessage } from "../components/ui/status-message.jsx";
import { getWorkoutProfileSettings } from "./store";
import {
  GROUP_KIND,
  SESSION_SOURCE,
  buildGeneratedPreviewSessionFromRankedExercises,
  canonicalSessionFromGeneratedPreview,
  createCanonicalExercise,
  createCanonicalSession,
  estimateExerciseTargetSeconds,
  estimateSessionTargetSeconds,
  formatTargetReps,
  normalizeRankedExercise,
  previewBlockFromRankedExercise,
} from "./sessionModel";

const TIME_OPTIONS = [
  { label: "30m", value: "low" },
  { label: "45m", value: "medium" },
  { label: "60m", value: "high" },
];

const SESSION_TYPE_OPTIONS = [
  ...TIME_OPTIONS,
  { label: "Custom", value: "custom" },
];

const PUSH_PATTERNS = new Set(["horizontal_push", "vertical_push", "isolation_push", "lateral_raise"]);
const PULL_PATTERNS = new Set(["horizontal_pull", "vertical_pull", "isolation_pull"]);
const LEG_PATTERNS = new Set(["knee_dominant", "hip_hinge", "isolation_legs"]);
const DEFAULT_WORKING_TIME_PER_SET_SECONDS = 90;
const DEFAULT_REST_SECONDS = 90;

function toPositiveInt(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.round(parsed);
}

function formatEstimatedDurationLabel(totalSeconds) {
  const seconds = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes > 0 && remainingSeconds > 0) return `${minutes}m ${remainingSeconds}s`;
  if (minutes > 0) return `${minutes}m`;
  return `${remainingSeconds}s`;
}

function buildExerciseTimeSummary(block, workingTimePerSetSeconds) {
  const workingSeconds = toPositiveInt(
    block?.workingSetSeconds ?? block?.workingSetTimeSeconds ?? workingTimePerSetSeconds,
    DEFAULT_WORKING_TIME_PER_SET_SECONDS,
  );
  const restSeconds = toPositiveInt(block?.restSeconds, DEFAULT_REST_SECONDS);
  const totalSeconds = estimateExerciseTargetSeconds(block, {
    defaultWorkingSetSeconds: workingTimePerSetSeconds,
  });
  return `${formatEstimatedDurationLabel(totalSeconds)} · ${workingSeconds}s work · ${restSeconds}s rest`;
}

function normalizePreviewExercise(rawExercise) {
  const exercise = normalizeRankedExercise(rawExercise);
  return {
    ...exercise,
    targetWeight: (rawExercise?.targetWeight ?? rawExercise?.target_weight) == null ? null : exercise.targetWeight,
  };
}

function buildGeneratedSession(rankedExercises, timeBudget) {
  const previewSession = buildGeneratedPreviewSessionFromRankedExercises(rankedExercises, timeBudget);
  const canonicalSession = canonicalSessionFromGeneratedPreview(previewSession);
  const unweighted = new Set(rankedExercises.filter((exercise) => exercise.targetWeight == null).map((exercise) => exercise.id));
  return {
    ...canonicalSession,
    groups: canonicalSession.groups.map((group) => ({
      ...group,
      exercises: group.exercises.map((exercise) =>
        unweighted.has(exercise.id) ? { ...exercise, targetWeight: null } : exercise),
    })),
    totalTime: previewSession.totalTime,
    timeBudgetMinutes: previewSession.timeBudgetMinutes,
  };
}

function buildCustomSession(exercises, timeBudget) {
  const groups = exercises.map((exercise, index) => ({
    id: `custom-${exercise.id}-${index}`,
    kind: GROUP_KIND.SINGLE,
    exercises: [createCanonicalExercise(exercise)],
  }));
  const session = createCanonicalSession({
    title: "Custom Workout",
    source: SESSION_SOURCE.CUSTOM,
    timeBudget,
    groups,
  });
  return {
    ...session,
    totalTime: Math.round(estimateSessionTargetSeconds(session) / 60),
  };
}

function exerciseSearchText(exercise) {
  return [
    exercise?.name,
    exercise?.movementPattern,
    exercise?.movementPatternLabel,
    exercise?.equipment,
    ...(exercise?.primaryMuscles || []),
    ...(exercise?.secondaryMuscles || []),
  ].filter(Boolean).join(" ").toLowerCase();
}

function PreviewExercise({ block, position, workingTimePerSetSeconds, onSwap, remove }) {
  const weight = block.targetWeight == null ? "Bodyweight" : `${block.targetWeight} lb`;
  return (
    <div className="flex items-start gap-2 py-3">
      {position && <Badge variant="info" className="mt-0.5 shrink-0">{position}</Badge>}
      <div className="min-w-0 flex-1">
        <p className="font-semibold leading-tight wrap-break-word">{block.name}</p>
        <p className="jk-mono mt-1 text-xs tabular-nums">
          {block.targetSets} × {formatTargetReps(block.targetReps)} · {weight}
        </p>
        <p className="jk-mono mt-1 text-xs tabular-nums text-muted-foreground">
          {buildExerciseTimeSummary(block, workingTimePerSetSeconds)}
        </p>
      </div>
      {remove}
      {onSwap && (
        <IconButton variant="ghost" aria-label={`Swap ${block.name}`} title={`Swap ${block.name}`} onClick={onSwap}>
          <ArrowLeftRight size={18} aria-hidden="true" />
        </IconButton>
      )}
    </div>
  );
}

export default function SessionBuilder({ onStartSession, profileSettingsVersion = 0 }) {
  const [sessionMode, setSessionMode] = useState("auto");
  const [timeBudget, setTimeBudget] = useState("medium");
  const [tomorrow] = useState("lift");
  const [rankedExercises, setRankedExercises] = useState([]);
  const [selectableExercises, setSelectableExercises] = useState([]);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [libraryError, setLibraryError] = useState(null);
  const [session, setSession] = useState(null);
  const [customExerciseIds, setCustomExerciseIds] = useState([]);
  const [customSearchQuery, setCustomSearchQuery] = useState("");
  const [customStatus, setCustomStatus] = useState("");
  const [retry, setRetry] = useState(0);
  const searchRef = useRef(null);

  useEffect(() => {
    let cancelled = false;

    async function loadRankedExercises() {
      setLibraryLoading(true);
      setLibraryError(null);
      try {
        const [response, catalog] = await Promise.all([
          getRankedExercises({ forceRefresh: true, timeBudget }),
          getSelectableExercises(),
        ]);
        if (cancelled) return;
        setSelectableExercises(catalog.map(normalizePreviewExercise));
        setRankedExercises(
          (Array.isArray(response) ? response : [])
            .map(normalizePreviewExercise)
            .filter((exercise) => exercise.id && exercise.name),
        );
        setLibraryError(null);
      } catch (error) {
        if (cancelled) return;
        setRankedExercises([]);
        setLibraryError(error?.message || "Failed to load exercise library.");
      } finally {
        if (!cancelled) setLibraryLoading(false);
      }
    }
    loadRankedExercises();
    return () => {
      cancelled = true;
    };
  }, [profileSettingsVersion, retry, timeBudget]);

  useEffect(() => {
    if (sessionMode === "auto") {
      setSession(rankedExercises.length > 0 ? buildGeneratedSession(rankedExercises, timeBudget) : null);
    }
  }, [timeBudget, rankedExercises, sessionMode]);

  const selectedExerciseIds = useMemo(
    () => new Set((session?.groups || []).flatMap((group) => (
      group.exercises || []
    ).map((exercise) => exercise.id))),
    [session?.groups],
  );

  const customExercises = useMemo(
    () => customExerciseIds
      .map((id) => selectableExercises.find((exercise) => exercise.id === id))
      .filter(Boolean),
    [customExerciseIds, selectableExercises],
  );

  const customSession = useMemo(
    () => buildCustomSession(customExercises, timeBudget),
    [customExercises, timeBudget],
  );

  const activePreviewSession = sessionMode === "custom" ? customSession : session;

  const customSearchResults = useMemo(() => {
    const query = customSearchQuery.trim().toLowerCase();
    if (!query) return [];
    return selectableExercises
      .filter((exercise) => (
        !customExerciseIds.includes(exercise.id) &&
        exerciseSearchText(exercise).includes(query)
      ))
      .slice(0, 8);
  }, [customExerciseIds, customSearchQuery, selectableExercises]);

  const getReplacement = (exercise) => {
    if (!exercise.substituteGroupId) return undefined;
    return selectableExercises.find((candidate) =>
      candidate.substituteGroupId === exercise.substituteGroupId &&
      !selectedExerciseIds.has(candidate.id),
    );
  };

  const handleSwap = (groupId, exercise, replacement) => {
    const blockIndex = exercise.sourceMeta?.backendBlockIndex ?? exercise.backendBlockIndex ?? 0;
    const pairId = exercise.sourceMeta?.supersetPairId ?? exercise.supersetPairId ?? null;
    const nextExercise = createCanonicalExercise(previewBlockFromRankedExercise(replacement, blockIndex, pairId));
    if (replacement.targetWeight == null) nextExercise.targetWeight = null;
    setSession((previous) => {
      const groups = previous.groups.map((group) => group.id === groupId
        ? { ...group, exercises: group.exercises.map((block) => block.id === exercise.id ? nextExercise : block) }
        : group);
      const totalSeconds = groups.flatMap((group) => group.exercises)
        .reduce((seconds, block) => seconds + block.sourceMeta.estimatedSeconds, 0);
      return { ...previous, groups, totalTime: Math.round(totalSeconds / 60) };
    });
  };

  const clearCustomSearch = () => {
    setCustomSearchQuery("");
    searchRef.current?.focus();
  };

  const handleAddCustomExercise = (exercise) => {
    setCustomExerciseIds((previous) => previous.includes(exercise.id) ? previous : [...previous, exercise.id]);
    setCustomStatus(`Added ${exercise.name}.`);
    clearCustomSearch();
  };

  const handleRemoveCustomExercise = (exercise) => {
    setCustomExerciseIds((previous) => previous.filter((id) => id !== exercise.id));
    setCustomStatus(`Removed ${exercise.name}.`);
    searchRef.current?.focus();
  };

  const handleSessionTypeChange = (value) => {
    if (!value) return;
    if (value === "custom") {
      setSession(null);
      setSessionMode("custom");
      return;
    }
    setTimeBudget(value);
    setSessionMode("auto");
  };

  const canStart = !libraryLoading && !libraryError && Boolean(activePreviewSession?.groups?.length);
  const settings = getWorkoutProfileSettings();
  const workingTimePerSetSeconds = toPositiveInt(
    settings?.workingTimePerSetSeconds,
    DEFAULT_WORKING_TIME_PER_SET_SECONDS,
  );

  const workoutFocusLabel = useMemo(() => {
    let hasPush = false;
    let hasPull = false;
    let hasLegs = false;
    for (const group of activePreviewSession?.groups || []) {
      for (const exercise of group.exercises || []) {
        const pattern = exercise?.movementPattern;
        if (!pattern) continue;
        if (PUSH_PATTERNS.has(pattern)) hasPush = true;
        if (PULL_PATTERNS.has(pattern)) hasPull = true;
        if (LEG_PATTERNS.has(pattern)) hasLegs = true;
      }
    }
    const focus = [];
    if (hasPush) focus.push("Push");
    if (hasPull) focus.push("Pull");
    if (hasLegs) focus.push("Legs");
    return focus.length ? focus.join(" + ") : "Workout";
  }, [activePreviewSession]);

  const showGeneratedPreview = sessionMode === "auto" && canStart;

  return (
    <div className="grid gap-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="jk-display text-[32px] leading-none">Session</h1>
        {showGeneratedPreview && (
          <Badge variant="info" className="jk-mono tabular-nums">
            {workoutFocusLabel} · ~{session.totalTime} min
          </Badge>
        )}
      </header>

      <SegmentedControl
        className="w-full [&>input[type=radio]]:hidden"
        aria-label="Session duration or mode"
        value={sessionMode === "custom" ? "custom" : timeBudget}
        onValueChange={handleSessionTypeChange}
      >
        {SESSION_TYPE_OPTIONS.map(({ value, label }) => (
          <SegmentedControlItem key={value} value={value}>{label}</SegmentedControlItem>
        ))}
      </SegmentedControl>

      {libraryLoading && <StatusMessage live>Loading exercises…</StatusMessage>}
      {libraryError && (
        <div className="grid justify-items-start gap-2">
          <StatusMessage tone="danger">Could not load exercises. {libraryError}</StatusMessage>
          <Button variant="secondary" onClick={() => setRetry((previous) => previous + 1)}>Retry</Button>
        </div>
      )}

      {showGeneratedPreview && (
        <div className="grid gap-2 pb-4">
          {session.groups.map((group) => (
            <Card key={group.id} className="gap-0 px-3 py-0">
              <div className="divide-y divide-border">
                {group.exercises.map((block, index) => {
                  const replacement = getReplacement(block);
                  return (
                    <PreviewExercise
                      key={block.sourceMeta.backendBlockIndex ?? block.id}
                      block={block}
                      position={group.kind === GROUP_KIND.SUPERSET ? `A${index + 1}` : null}
                      workingTimePerSetSeconds={workingTimePerSetSeconds}
                      onSwap={replacement ? () => handleSwap(group.id, block, replacement) : undefined}
                    />
                  );
                })}
              </div>
            </Card>
          ))}
        </div>
      )}

      {!libraryLoading && !libraryError && sessionMode === "auto" && !showGeneratedPreview && (
        rankedExercises.length > 0 && !session ? (
          <StatusMessage live>Generating session…</StatusMessage>
        ) : (
          <div className="grid justify-items-start gap-2">
            <StatusMessage>No suggested exercises fit your weekly targets and recovery today.</StatusMessage>
            <Button variant="secondary" onClick={() => {
              handleSessionTypeChange("custom");
              requestAnimationFrame(() => searchRef.current?.focus());
            }}>Choose exercises</Button>
          </div>
        )
      )}

      {sessionMode === "custom" && (
        <div className="grid gap-3 pb-4">
          <SearchInput
            ref={searchRef}
            id="custom-session-search"
            aria-label="Find an exercise"
            clearLabel="Clear custom exercise search"
            placeholder="Find an exercise"
            value={customSearchQuery}
            onValueChange={setCustomSearchQuery}
          />
          {!libraryLoading && !libraryError && customSearchQuery.trim() && !customSearchResults.length && (
            <div className="grid justify-items-start gap-2">
              <StatusMessage live>No matching unselected exercises.</StatusMessage>
              <Button variant="secondary" onClick={clearCustomSearch}>Clear search</Button>
            </div>
          )}
          {customSearchResults.length > 0 && (
            <ul className="grid gap-1">
              {customSearchResults.map((exercise) => (
                <li key={exercise.id}>
                  <Button
                    variant="secondary"
                    className="w-full justify-between text-left"
                    aria-label={`Add ${exercise.name}`}
                    onClick={() => handleAddCustomExercise(exercise)}
                  >
                    <span className="min-w-0 wrap-break-word">{exercise.name}</span>
                    <Plus size={16} aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-center justify-between gap-2">
            <h2 className="jk-display flex items-center gap-2 text-xl">
              Selected <Badge className="jk-mono tabular-nums">{customExercises.length}</Badge>
            </h2>
            {customExercises.length > 0 && (
              <span className="jk-mono text-xs tabular-nums text-muted-foreground">~{customSession.totalTime} min</span>
            )}
          </div>
          <div className="sr-only" role="status">{customStatus}</div>
          {!customExercises.length && !libraryLoading && !libraryError && (
            <p className="text-sm text-muted-foreground">Choose at least one exercise to start.</p>
          )}
          {customExercises.length > 0 && (
            <ul className="grid gap-2">
              {customExercises.map((exercise) => (
                <li key={exercise.id}>
                  <Card className="gap-0 px-3 py-0">
                    <PreviewExercise block={exercise} workingTimePerSetSeconds={workingTimePerSetSeconds} remove={
                      <IconButton
                        aria-label={`Remove ${exercise.name}`}
                        title={`Remove ${exercise.name}`}
                        onClick={() => handleRemoveCustomExercise(exercise)}
                      >
                        <X size={18} aria-hidden="true" />
                      </IconButton>
                    } />
                  </Card>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {canStart && (
        <div className="sticky bottom-0 border-t border-border bg-background pb-3 pt-2">
          <Button
            variant="primary"
            size="lg"
            className="w-full"
            onClick={() => onStartSession({
              ...activePreviewSession,
              timeBudget,
              tomorrow,
              startTime: new Date().toISOString(),
            })}
          >
            <Play size={18} aria-hidden="true" />
            Start workout
          </Button>
        </div>
      )}
    </div>
  );
}
