import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  getRankedExercises, getSelectableExercises,
} from "./api";
import { Tag } from "../components/jk/Tag";
import { Button } from "../components/jk/Button";
import { StatusMessage } from "../components/jk/StatusMessage";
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
  const sets = Math.max(0, toPositiveInt(block?.targetSets, 0));
  const workingSeconds = toPositiveInt(
    block?.workingSetSeconds ?? block?.workingSetTimeSeconds ?? workingTimePerSetSeconds,
    DEFAULT_WORKING_TIME_PER_SET_SECONDS,
  );
  const restSeconds = toPositiveInt(block?.restSeconds, DEFAULT_REST_SECONDS);
  const totalSeconds = estimateExerciseTargetSeconds(block, {
    defaultWorkingSetSeconds: workingTimePerSetSeconds,
  });
  return `${formatEstimatedDurationLabel(totalSeconds)} - ${sets} sets, ${workingSeconds}s working, ${restSeconds}s rest`;
}

function buildGeneratedSession(rankedExercises, timeBudget) {
  const previewSession = buildGeneratedPreviewSessionFromRankedExercises(rankedExercises, timeBudget);
  const canonicalSession = canonicalSessionFromGeneratedPreview(previewSession);
  return {
    ...canonicalSession,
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

function exerciseId(exercise) {
  return exercise?.id || exercise?.exerciseId;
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

function InlineOptions({ value, onChange, options }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((opt) => (
        <Tag key={opt.value} active={value === opt.value} onClick={() => onChange(opt.value)}>
          {opt.label}
        </Tag>
      ))}
    </div>
  );
}

function SessionTypeOptions({ sessionMode, timeBudget, onChange }) {
  const value = sessionMode === "custom" ? "custom" : timeBudget;
  return <InlineOptions value={value} onChange={onChange} options={SESSION_TYPE_OPTIONS} />;
}

function SwapIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 50 50"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      <path
        fill="currentColor"
        d="M25 38c-7.2 0-13-5.8-13-13 0-3.2 1.2-6.2 3.3-8.6l1.5 1.3C15 19.7 14 22.3 14 25c0 6.1 4.9 11 11 11 1.6 0 3.1-.3 4.6-1l.8 1.8c-1.7.8-3.5 1.2-5.4 1.2z"
      />
      <path
        fill="currentColor"
        d="M34.7 33.7l-1.5-1.3c1.8-2 2.8-4.6 2.8-7.3 0-6.1-4.9-11-11-11-1.6 0-3.1.3-4.6 1l-.8-1.8c1.7-.8 3.5-1.2 5.4-1.2 7.2 0 13 5.8 13 13 0 3.1-1.2 6.2-3.3 8.6z"
      />
      <path fill="currentColor" d="M18 24h-2v-6h-6v-2h8z" />
      <path fill="currentColor" d="M40 34h-8v-8h2v6h6z" />
    </svg>
  );
}

function PreviewExerciseContent({ block, onSwap, isLoading, hasReplacement }) {
  const targetWeightLabel =
    block.targetWeight === null || block.targetWeight === undefined
      ? "BW"
      : block.targetWeight;

  return (
    <div className="px-3 py-2">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[22px] font-semibold leading-tight">{block.name}</p>
          <p className="text-[16px] text-[var(--neutral-600)]">
            {block.targetSets} × {formatTargetReps(block.targetReps)} · {targetWeightLabel} {block.weightUnit || 'lb'}
          </p>
        </div>
        {hasReplacement && (
          <button
            className="h-10 w-10 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--paper-50)] cursor-pointer text-[var(--neutral-700)] flex items-center justify-center shrink-0 disabled:opacity-50"
            aria-label="Swap exercise"
            title="Swap exercise"
            onClick={onSwap}
            disabled={isLoading}
          >
            <SwapIcon />
          </button>
        )}
      </div>
    </div>
  );
}

function PreviewRow({ block, onSwap, isLoading, workingTimePerSetSeconds, hasReplacement }) {
  const timeSummary = buildExerciseTimeSummary(block, workingTimePerSetSeconds);
  return (
    <div className="rounded-[14px] border border-[var(--neutral-300)] overflow-hidden bg-[var(--neutral-50)]">
      <div className="px-3 py-1.5 text-[12px] text-[var(--accent-sky-deep)] bg-[rgba(92,130,176,0.14)]">{timeSummary}</div>
      <PreviewExerciseContent block={block} onSwap={onSwap} isLoading={isLoading} hasReplacement={hasReplacement} />
    </div>
  );
}

function SupersetPreviewCard({
  firstBlock,
  secondBlock,
  supersetLabel,
  onSwapFirst,
  onSwapSecond,
  isLoadingFirst,
  isLoadingSecond,
  workingTimePerSetSeconds,
  hasReplacementFirst,
  hasReplacementSecond,
}) {
  const firstTimeSummary = buildExerciseTimeSummary(firstBlock, workingTimePerSetSeconds);
  const secondTimeSummary = buildExerciseTimeSummary(secondBlock, workingTimePerSetSeconds);
  return (
    <div className="rounded-[14px] border border-[var(--neutral-300)] overflow-hidden bg-[var(--neutral-50)]">
      <div className="px-3 py-1.5 text-[12px] text-[var(--accent-sky-deep)] bg-[rgba(92,130,176,0.14)] space-y-0.5">
        <p>{supersetLabel}</p>
        <p className="text-[11px] text-[var(--accent-sky)]">A1 · {firstTimeSummary}</p>
        <p className="text-[11px] text-[var(--accent-sky)]">A2 · {secondTimeSummary}</p>
      </div>
      <div className="divide-y divide-[var(--neutral-200)]">
        <PreviewExerciseContent block={firstBlock} onSwap={onSwapFirst} isLoading={isLoadingFirst} hasReplacement={hasReplacementFirst} />
        <PreviewExerciseContent block={secondBlock} onSwap={onSwapSecond} isLoading={isLoadingSecond} hasReplacement={hasReplacementSecond} />
      </div>
    </div>
  );
}

export default function SessionBuilder({ onStartSession, profileSettingsVersion = 0 }) {
  const [sessionMode, setSessionMode] = useState("generated");
  const [timeBudget, setTimeBudget] = useState("medium");
  const [tomorrow, setTomorrow] = useState("lift");
  const [rankedExercises, setRankedExercises] = useState([]);
  const [selectableExercises, setSelectableExercises] = useState([]);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [libraryError, setLibraryError] = useState(null);
  const [session, setSession] = useState(null);
  const [customExerciseIds, setCustomExerciseIds] = useState([]);
  const [customSearchQuery, setCustomSearchQuery] = useState("");
  const [swapLoading, setSwapLoading] = useState(new Set());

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
        if (!cancelled) setSelectableExercises(catalog.map(normalizeRankedExercise));
        if (cancelled) return;
        setRankedExercises(
          (Array.isArray(response) ? response : [])
            .map(normalizeRankedExercise)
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
  }, [profileSettingsVersion, timeBudget]);

  useEffect(() => {
    if (!rankedExercises.length || sessionMode !== "generated") {
      setSession(null);
      return;
    }
    setSession(buildGeneratedSession(rankedExercises, timeBudget));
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

  const getHasReplacement = useCallback((exerciseId, substituteGroupId) => {
    if (!substituteGroupId || sessionMode !== "generated") return false;
    return selectableExercises.some(
      (exercise) =>
        exercise.substituteGroupId === substituteGroupId &&
        exercise.id !== exerciseId &&
        !selectedExerciseIds.has(exercise.id),
    );
  }, [selectableExercises, selectedExerciseIds, sessionMode]);

  const handleSwap = (groupId, targetExercise) => {
    const targetExerciseId = exerciseId(targetExercise);
    const blockIndex = targetExercise?.sourceMeta?.backendBlockIndex ?? targetExercise?.backendBlockIndex ?? 0;
    const supersetPairId = targetExercise?.sourceMeta?.supersetPairId ?? targetExercise?.supersetPairId ?? null;
    const loadingKey = `${blockIndex}-${targetExerciseId}`;
    setSwapLoading((prev) => new Set(prev).add(loadingKey));
    try {
      const current = targetExercise;
      if (!current?.substituteGroupId) return;
      const selectedIds = new Set((session?.groups || []).flatMap((group) => (
        group.exercises || []
      ).map((exercise) => exercise.id)));
      const alternative = selectableExercises.find((exercise) => (
        exercise.substituteGroupId === current.substituteGroupId &&
        exercise.id !== targetExerciseId &&
        !selectedIds.has(exercise.id)
      ));
      if (!alternative) return;
      setSession((prev) => ({
        ...prev,
        groups: (prev?.groups || []).map((group) => {
          if (group.id !== groupId) return group;
          return {
            ...group,
            exercises: group.exercises.map((exercise) => (
              exercise.id === targetExerciseId
                ? createCanonicalExercise(previewBlockFromRankedExercise(alternative, blockIndex, supersetPairId))
                : exercise
            )),
          };
        }),
      }));
    } catch (error) {
      console.error("Swap failed:", error);
    } finally {
      setSwapLoading((prev) => {
        const next = new Set(prev);
        next.delete(loadingKey);
        return next;
      });
    }
  };

  const toggleCustomExercise = (targetExerciseId) => {
    setCustomExerciseIds((prev) => (
      prev.includes(targetExerciseId)
        ? prev.filter((id) => id !== targetExerciseId)
        : [...prev, targetExerciseId]
    ));
  };

  const handleAddCustomExercise = (targetExerciseId) => {
    setCustomExerciseIds((prev) => (
      prev.includes(targetExerciseId) ? prev : [...prev, targetExerciseId]
    ));
    setCustomSearchQuery("");
  };

  const handleSessionTypeChange = (value) => {
    if (value === "custom") {
      setSessionMode("custom");
      return;
    }
    setTimeBudget(value);
    setSessionMode("generated");
  };

  const canStart = !libraryLoading && !libraryError && Boolean(activePreviewSession?.groups?.length);
  const todayLabel = useMemo(
    () =>
      new Date().toLocaleDateString("en-US", {
        weekday: "long",
        month: "long",
        day: "numeric",
      }),
    [],
  );

  const supersetOrder = useMemo(() => {
    const order = new Map();
    if (!activePreviewSession?.groups?.length) return order;
    let currentSuperset = 0;
    activePreviewSession.groups.forEach((group) => {
      if (group.kind !== GROUP_KIND.SUPERSET) return;
      if (order.has(group.id)) return;
      currentSuperset += 1;
      order.set(group.id, currentSuperset);
    });
    return order;
  }, [activePreviewSession]);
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

  const previewGroups = useMemo(() => {
    if (!activePreviewSession?.groups?.length) return [];
    return activePreviewSession.groups.map((group, index) => {
      const exercises = group.exercises || [];
      if (group.kind === GROUP_KIND.SUPERSET && exercises.length >= 2) {
        return {
          type: "superset",
          key: `superset-${group.id}-${index}`,
          group,
          first: { block: exercises[0], index: 0 },
          second: { block: exercises[1], index: 1 },
        };
      }
      return {
        type: "single",
        key: `single-${exercises[0]?.id}-${index}`,
        group,
        block: exercises[0],
        index,
      };
    });
  }, [activePreviewSession]);

  return (
    <div className="space-y-4 pb-6">
        <p className="jk-display text-[32px] leading-none">{todayLabel}</p>

        <div className="flex items-center gap-2 flex-wrap">
          <SessionTypeOptions
            sessionMode={sessionMode}
            timeBudget={timeBudget}
            onChange={handleSessionTypeChange}
          />
        </div>

        {libraryError && (
          <StatusMessage tone="danger">Exercise library sync error: {libraryError}</StatusMessage>
        )}

        {libraryLoading && <StatusMessage>Loading exercise library...</StatusMessage>}
        {!libraryLoading && !libraryError && rankedExercises.length === 0 && sessionMode === "generated" && (
          <StatusMessage>No suggested exercises fit your remaining weekly targets and recovery right now. You can rest or choose exercises manually.</StatusMessage>
        )}
        {!libraryLoading && !libraryError && rankedExercises.length > 0 && sessionMode === "generated" && !session && (
          <StatusMessage>
            Generating session...
          </StatusMessage>
        )}
        {sessionMode === "custom" && (
          <div className="space-y-3">
            <div className="border-t border-[var(--neutral-200)]" />
            <div>
              <p className="text-[16px] font-semibold text-[var(--neutral-800)]">Build a custom session</p>
              <p className="text-[13px] text-[var(--neutral-600)]">Search for exercises to add them as single-exercise blocks.</p>
            </div>
            {customExercises.length > 0 && (
              <div className="space-y-2">
                <p className="text-[13px] font-semibold text-[var(--neutral-600)]">Selected</p>
                <div className="space-y-2">
                  {customExercises.map((exercise) => (
                    <button
                      key={exercise.id}
                      type="button"
                      onClick={() => toggleCustomExercise(exercise.id)}
                      className="w-full rounded-[14px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 py-2 text-left"
                    >
                      <p className="text-[17px] font-semibold text-[var(--neutral-800)]">{exercise.name}</p>
                      <p className="text-[13px] text-[var(--neutral-600)]">Remove from custom session</p>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {customExercises.length === 0 && (
              <StatusMessage>Select at least one exercise to build your session.</StatusMessage>
            )}
            <div className="space-y-2">
              <label className="block">
                <span className="text-[13px] font-semibold text-[var(--neutral-600)]">Find an exercise</span>
                <input
                  type="search"
                  value={customSearchQuery}
                  onChange={(event) => setCustomSearchQuery(event.target.value)}
                  placeholder="Search by name, muscle, pattern, or equipment"
                  className="mt-1 w-full h-11 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 text-[15px] text-[var(--neutral-800)] placeholder:text-[var(--neutral-500)] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
                />
              </label>
              {customSearchQuery.trim() && customSearchResults.length === 0 && (
                <p className="text-[13px] text-[var(--neutral-600)]">No matching unselected exercises.</p>
              )}
              {customSearchResults.length > 0 && (
                <div className="grid grid-cols-1 gap-2">
                  {customSearchResults.map((exercise) => (
                  <button
                    key={exercise.id}
                    type="button"
                    onClick={() => handleAddCustomExercise(exercise.id)}
                    className="w-full rounded-[14px] border border-[var(--neutral-200)] bg-[var(--paper-50)] px-3 py-2 text-left"
                  >
                    <p className="text-[16px] font-semibold text-[var(--neutral-800)]">{exercise.name}</p>
                    <p className="text-[12px] text-[var(--neutral-600)]">
                      {exercise.targetSets} × {formatTargetReps(exercise.targetReps)} · {exercise.weightUnit || "lb"}
                    </p>
                  </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {activePreviewSession?.groups?.length > 0 && (
          <>
            {sessionMode !== "custom" && <div className="border-t border-[var(--neutral-200)]" />}
            <p className="text-[16px] text-[var(--neutral-600)]">
              ~{activePreviewSession.totalTime} min · {workoutFocusLabel}
            </p>
            <div className="space-y-3">
              {previewGroups.map((group) => {
                if (group.type === "superset") {
                  const firstBlockIndex = group.first.block.sourceMeta?.backendBlockIndex ?? group.first.index;
                  const secondBlockIndex = group.second.block.sourceMeta?.backendBlockIndex ?? group.second.index;
                  return (
                    <SupersetPreviewCard
                      key={group.key}
                      firstBlock={group.first.block}
                      secondBlock={group.second.block}
                      supersetLabel={`Superset ${supersetOrder.get(group.group.id)}`}
                      onSwapFirst={() => handleSwap(group.group.id, group.first.block)}
                      onSwapSecond={() => handleSwap(group.group.id, group.second.block)}
                      isLoadingFirst={swapLoading.has(`${firstBlockIndex}-${group.first.block.id}`)}
                      isLoadingSecond={swapLoading.has(`${secondBlockIndex}-${group.second.block.id}`)}
                      hasReplacementFirst={getHasReplacement(group.first.block.id, group.first.block.substituteGroupId)}
                      hasReplacementSecond={getHasReplacement(group.second.block.id, group.second.block.substituteGroupId)}
                      workingTimePerSetSeconds={workingTimePerSetSeconds}
                    />
                  );
                }
                if (!group.block) return null;
                const blockIndex = group.block.sourceMeta?.backendBlockIndex ?? group.index;
                return (
                  <PreviewRow
                    key={group.key}
                    block={group.block}
                    onSwap={() => handleSwap(group.group.id, group.block)}
                    isLoading={swapLoading.has(`${blockIndex}-${group.block.id}`)}
                    hasReplacement={getHasReplacement(group.block.id, group.block.substituteGroupId)}
                    workingTimePerSetSeconds={workingTimePerSetSeconds}
                  />
                );
              })}
              <div className="pt-3">
                <Button
                  size="lg"
                  className="w-full"
                  onClick={() => {
                    if (!activePreviewSession) return;
                    onStartSession({
                      ...activePreviewSession,
                      timeBudget,
                      tomorrow,
                      startTime: new Date().toISOString(),
                    });
                  }}
                  disabled={!canStart}
                >
                  Start session
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
  );
}
