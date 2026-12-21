import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getRankedExercises, getSelectableExercises, peekRankedExercises, peekSelectableExercises, prefetchRankedExercises,
} from "./api";
import { useWorkoutQuery } from "./useWorkoutQuery";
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

function normalizePreviewExercises(rows) {
  return Array.isArray(rows)
    ? rows.map(normalizePreviewExercise).filter(exercise => exercise.id && exercise.name)
    : [];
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
  const [swapsByBudget, setSwapsByBudget] = useState({});
  const [customSelections, setCustomSelections] = useState([]);
  const [customSearchQuery, setCustomSearchQuery] = useState("");
  const [customStatus, setCustomStatus] = useState("");
  const searchRef = useRef(null);

  const peekRanked = useCallback(() => peekRankedExercises({ timeBudget }), [timeBudget]);
  const loadRanked = useCallback(options => getRankedExercises({ ...options, timeBudget }), [timeBudget]);
  const ranked = useWorkoutQuery(peekRanked, loadRanked, { enabled: sessionMode === "auto" });
  const selectable = useWorkoutQuery(peekSelectableExercises, getSelectableExercises);
  const selectableExercises = useMemo(() => normalizePreviewExercises(selectable.data), [selectable.data]);
  const generated = useMemo(() => {
    const exercises = normalizePreviewExercises(ranked.data);
    return exercises.length ? buildGeneratedSession(exercises, timeBudget) : null;
  }, [ranked.data, timeBudget]);
  const selectableById = useMemo(() => new Map(
    selectableExercises.map(exercise => [exercise.id, exercise]),
  ), [selectableExercises]);
  const swaps = swapsByBudget[timeBudget];
  const session = useMemo(() => {
    if (!generated || !swaps || !selectable.data) return generated;
    const usedIds = new Set(generated.groups.flatMap(group => group.exercises.map(exercise => exercise.id)));
    const groups = generated.groups.map(group => ({
      ...group,
      exercises: group.exercises.map(exercise => {
        const replacement = selectableById.get(swaps[exercise.id]);
        if (!replacement || usedIds.has(replacement.id)) return exercise;
        usedIds.delete(exercise.id);
        usedIds.add(replacement.id);
        const blockIndex = exercise.sourceMeta?.backendBlockIndex ?? exercise.backendBlockIndex ?? 0;
        const pairId = exercise.sourceMeta?.supersetPairId ?? exercise.supersetPairId ?? null;
        const next = createCanonicalExercise(previewBlockFromRankedExercise(replacement, blockIndex, pairId));
        if (replacement.targetWeight == null) next.targetWeight = null;
        return next;
      }),
    }));
    const totalSeconds = groups.flatMap(group => group.exercises)
      .reduce((seconds, exercise) => seconds + exercise.sourceMeta.estimatedSeconds, 0);
    return { ...generated, groups, totalTime: Math.round(totalSeconds / 60) };
  }, [generated, selectable.data, selectableById, swaps]);
  useEffect(() => {
    if (!selectable.data) return;
    setCustomSelections(previous => previous.every(id => selectableById.has(id))
      ? previous : previous.filter(id => selectableById.has(id)));
    setSwapsByBudget(previous => {
      if (Object.values(previous).every(budget => Object.values(budget).every(id => selectableById.has(id)))) return previous;
      return Object.fromEntries(Object.entries(previous).map(([budget, selections]) => [
        budget, Object.fromEntries(Object.entries(selections).filter(([, id]) => selectableById.has(id))),
      ]));
    });
  }, [selectable.data, selectableById]);
  const customExerciseIds = useMemo(() => new Set(customSelections), [customSelections]);
  const customExercises = useMemo(() => customSelections.map(id => selectableById.get(id)).filter(Boolean),
    [customSelections, selectableById]);

  const modeQuery = sessionMode === "auto" ? ranked : selectable;
  const libraryLoading = !session && sessionMode === "auto" ? ranked.loading
    : sessionMode === "custom" && selectable.loading && !customExercises.length;
  const libraryError = modeQuery.data === undefined && modeQuery.error
    && (sessionMode === "auto" ? !session : !customExercises.length) ? modeQuery.error.message : null;

  const selectedExerciseIds = useMemo(
    () => new Set((session?.groups || []).flatMap((group) => (
      group.exercises || []
    ).map((exercise) => exercise.id))),
    [session?.groups],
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
        !customExerciseIds.has(exercise.id) &&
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
    const index = session.groups.find(group => group.id === groupId)?.exercises.indexOf(exercise);
    const original = generated.groups.find(group => group.id === groupId)?.exercises[index];
    if (!original) return;
    setSwapsByBudget(previous => ({
      ...previous,
      [timeBudget]: { ...previous[timeBudget], [original.id]: replacement.id },
    }));
  };

  const clearCustomSearch = () => {
    setCustomSearchQuery("");
    searchRef.current?.focus();
  };

  const handleAddCustomExercise = (exercise) => {
    setCustomSelections(previous => previous.includes(exercise.id) ? previous : [...previous, exercise.id]);
    setCustomStatus(`Added ${exercise.name}.`);
    clearCustomSearch();
  };

  const handleRemoveCustomExercise = (exercise) => {
    setCustomSelections(previous => previous.filter(id => id !== exercise.id));
    setCustomStatus(`Removed ${exercise.name}.`);
    searchRef.current?.focus();
  };

  const handleSessionTypeChange = (value) => {
    if (!value) return;
    if (value === "custom") {
      setSessionMode("custom");
      return;
    }
    setTimeBudget(value);
    setSessionMode("auto");
  };

  const canStart = !libraryLoading && !libraryError && Boolean(activePreviewSession?.groups?.length);
  const settings = useMemo(() => getWorkoutProfileSettings(), [profileSettingsVersion]);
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
          <SegmentedControlItem
            key={value}
            value={value}
            onPointerEnter={value !== "custom" && value !== timeBudget ? () => void prefetchRankedExercises({ timeBudget: value }) : undefined}
            onFocus={value !== "custom" && value !== timeBudget ? () => void prefetchRankedExercises({ timeBudget: value }) : undefined}
          >{label}</SegmentedControlItem>
        ))}
      </SegmentedControl>

      {libraryLoading && <StatusMessage live>Loading exercises…</StatusMessage>}
      {libraryError && (
        <div className="grid justify-items-start gap-2">
          <StatusMessage tone="danger">Could not load exercises. {libraryError}</StatusMessage>
          <Button variant="secondary" onClick={modeQuery.retry}>Retry</Button>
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
        <div className="grid justify-items-start gap-2">
          <StatusMessage>No suggested exercises fit your weekly targets and recovery today.</StatusMessage>
          <Button variant="secondary" onClick={() => {
            handleSessionTypeChange("custom");
            requestAnimationFrame(() => searchRef.current?.focus());
          }}>Choose exercises</Button>
        </div>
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
            onClick={() => {
              const sessionId = crypto.randomUUID();
              onStartSession({
                ...activePreviewSession,
                id: sessionId,
                sessionId,
                timeBudget,
                tomorrow,
                startTime: new Date().toISOString(),
              });
            }}
          >
            <Play size={18} aria-hidden="true" />
            Start workout
          </Button>
        </div>
      )}
    </div>
  );
}
