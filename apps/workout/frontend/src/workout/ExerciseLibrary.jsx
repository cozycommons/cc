import { Input, InputClear, InputGroup } from '@ui-sdk/react/input';
import { X } from 'lucide-react';
import { sameSupersetStation } from './sessionModel';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  createExercise,
  getExerciseLibrary,
  listExercisePreferences,
  updateExerciseMetadata,
  updateExercisePreference,
} from './api';
import {
  getEquipmentLabel,
  getMovementPatternLabel,
  getMuscleLabel,
  normalizeBackendExercise,
  normalizeBackendExercises,
} from './libraryAdapter';
import {
  getExerciseOverrides,
  replaceExerciseOverrides,
  setExerciseOverride,
} from './store';
import { Tag } from '../components/jk/Tag';
import { Button } from '../components/jk/Button';
import { StatusMessage } from '../components/jk/StatusMessage';

export function ExerciseLibrarySearch({ value, onValueChange }) {
  return (
    <InputGroup className="flex min-w-0 flex-1 items-center rounded-[8px] border border-[var(--neutral-500)] bg-[var(--neutral-50)] focus-within:outline-2 focus-within:outline-[var(--neutral-600)]">
      <Input id="exercise-library-search" type="search" aria-label="Search exercise library"
        value={value} onValueChange={onValueChange} placeholder="Search exercises"
        className="min-w-0 flex-1 h-11 bg-transparent px-3 text-[14px] text-[var(--neutral-700)] placeholder:text-[var(--neutral-600)] outline-none" />
      <InputClear aria-label="Clear library search" className="h-11 w-11 flex shrink-0 items-center justify-center text-[var(--neutral-600)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--neutral-600)]">
        <X size={16} aria-hidden="true" />
      </InputClear>
    </InputGroup>
  );
}

function FilterChip({ label, active, onClick }) {
  return (
    <Tag active={active} onClick={onClick}>{label}</Tag>
  );
}

function mergePreferenceOverrides(baseOverrides, preferences) {
  const merged = { ...(baseOverrides || {}) };
  for (const pref of preferences || []) {
    const exerciseId = pref?.exercise_id;
    if (!exerciseId) continue;
    merged[exerciseId] = {
      ...(merged[exerciseId] || {}),
      isEnabled: pref.is_enabled !== false,
    };
  }
  return merged;
}

function toMetadataUpdatePayload(patch) {
  const repRange = Array.isArray(patch?.repRange)
    ? patch.repRange.map((value) => Number(value)).filter((value) => Number.isFinite(value))
    : null;
  const workingWeight = Number(patch?.seedWeight);
  const defaultSets = Number(patch?.defaultSets);
  const restSeconds = Number(patch?.restSeconds);

  return {
    default_sets: Number.isFinite(defaultSets) ? defaultSets : null,
    rep_range: repRange && repRange.length >= 2 ? [repRange[0], repRange[1]] : null,
    working_weight: Number.isFinite(workingWeight) ? workingWeight : null,
    weight_unit: 'lb',
    rest_seconds: Number.isFinite(restSeconds) ? restSeconds : null,
    notes: patch?.notes ?? '',
  };
}

function DefaultField({ label, value, onChange, min, step }) {
  return (
    <label className="rounded-[8px] bg-[var(--neutral-100)] p-2 block">
      <span className="text-[10px] text-[var(--neutral-500)]">{label}</span>
      <input
        type="number"
        inputMode="decimal"
        min={min}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="mt-0.5 w-full bg-transparent text-[13px] font-semibold text-[var(--neutral-800)] focus:outline-none"
      />
    </label>
  );
}

function ExerciseCard({
  exercise,
  exerciseMap,
  override,
  onSaveDefaults,
  onToggleEnabled,
  savingPreference,
  onToggleFavorite,
  savingFavorite,
}) {
  const [expanded, setExpanded] = useState(false);
  const current = override || {};
  const savedSets = current.defaultSets ?? exercise.defaultSets;
  const savedRepRange = current.repRange ?? exercise.repRange;
  const savedSeedWeight = current.seedWeight ?? exercise.seedWeight;
  const savedRestSeconds = current.restSeconds ?? exercise.restSeconds;
  const note = current.notes ?? exercise.notes ?? '';
  const isEnabled = current.isEnabled !== false;

  const [draftSets, setDraftSets] = useState(String(savedSets ?? ''));
  const [draftRepMin, setDraftRepMin] = useState(String(savedRepRange?.[0] ?? ''));
  const [draftRepMax, setDraftRepMax] = useState(String(savedRepRange?.[1] ?? ''));
  const [draftWeight, setDraftWeight] = useState(String(savedSeedWeight ?? ''));
  const [draftRest, setDraftRest] = useState(String(savedRestSeconds ?? ''));
  const [justSaved, setJustSaved] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [savingDefaults, setSavingDefaults] = useState(false);

  useEffect(() => {
    setDraftSets(String(savedSets ?? ''));
    setDraftRepMin(String(savedRepRange?.[0] ?? ''));
    setDraftRepMax(String(savedRepRange?.[1] ?? ''));
    setDraftWeight(String(savedSeedWeight ?? ''));
    setDraftRest(String(savedRestSeconds ?? ''));
  }, [savedSets, savedRepRange, savedSeedWeight, savedRestSeconds]);

  const isDirty = (
    draftSets !== String(savedSets ?? '') ||
    draftRepMin !== String(savedRepRange?.[0] ?? '') ||
    draftRepMax !== String(savedRepRange?.[1] ?? '') ||
    draftWeight !== String(savedSeedWeight ?? '') ||
    draftRest !== String(savedRestSeconds ?? '')
  );

  const saveQuick = useCallback(async () => {
    const sets = Number(draftSets);
    const repMin = Number(draftRepMin);
    const repMax = Number(draftRepMax);
    const rest = Number(draftRest);
    const seedWeight = draftWeight.trim() === '' ? null : Number(draftWeight);
    if (!Number.isInteger(sets) || sets < 1) {
      setSaveError('Sets must be a positive whole number.');
      return;
    }
    if (!Number.isInteger(repMin) || repMin < 1 || !Number.isInteger(repMax) || repMax < repMin) {
      setSaveError('Enter a valid rep range with a positive minimum.');
      return;
    }
    if (!Number.isInteger(rest) || rest < 0) {
      setSaveError('Rest must be a whole number of seconds (0 or more).');
      return;
    }
    if (seedWeight !== null && (!Number.isFinite(seedWeight) || seedWeight < 0)) {
      setSaveError('Weight must be 0 or more.');
      return;
    }

    setSaveError(null);
    setSavingDefaults(true);
    try {
      const saved = await onSaveDefaults(exercise.id, {
        defaultSets: sets,
        repRange: [repMin, repMax],
        seedWeight,
        restSeconds: rest,
        notes: note,
      });
      if (saved === false) return;
      setJustSaved(true);
      window.setTimeout(() => setJustSaved(false), 1500);
    } finally {
      setSavingDefaults(false);
    }
  }, [draftRepMax, draftRepMin, draftRest, draftSets, draftWeight, exercise.id, note, onSaveDefaults]);

  return (
    <div className={`rounded-[14px] border border-[var(--neutral-200)] bg-[var(--neutral-50)] p-3 ${isEnabled ? '' : 'opacity-70'}`}>
      <button
        type="button"
        className="w-full text-left cursor-pointer"
        aria-expanded={expanded}
        aria-controls={`exercise-details-${exercise.id}`}
        onClick={() => setExpanded((v) => !v)}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-[16px] font-semibold leading-tight">{exercise.name}</h3>
            <p className="text-[12px] text-[var(--neutral-600)] mt-1">
              {exercise.primaryMuscles.map((muscle) => getMuscleLabel(muscle)).join(', ')}
            </p>
          </div>
          <span className="text-[14px] leading-none text-[var(--neutral-600)]" aria-hidden="true">
            {expanded ? '▴' : '▾'}
          </span>
        </div>
      </button>

      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10px]">
        <button type="button" aria-pressed={exercise.favorite}
          aria-label={`Weekly favorite: ${exercise.name}`}
          disabled={savingFavorite}
          onClick={() => onToggleFavorite(exercise.id, !exercise.favorite)}
          className="rounded-full px-2 py-0.5 border border-[var(--neutral-300)] disabled:opacity-50"
        >{savingFavorite ? 'Saving…' : exercise.favorite ? '★ Weekly favorite' : '☆ Favorite'}</button>
        <button
          type="button"
          onClick={() => onToggleEnabled(exercise.id, !isEnabled)}
          disabled={savingPreference}
          className={`rounded-full px-2 py-0.5 border cursor-pointer disabled:opacity-50 ${
            isEnabled
              ? 'bg-[rgba(79,121,66,0.16)] border-[rgba(79,121,66,0.4)] text-[var(--accent-moss-deep)]'
              : 'bg-[rgba(130,57,30,0.14)] border-[rgba(130,57,30,0.35)] text-[var(--accent-clay-deep)]'
          }`}
        >
          {savingPreference ? 'Saving…' : isEnabled ? 'Enabled' : 'Disabled'}
        </button>
        <span className="rounded-full bg-[var(--neutral-100)] border border-[var(--neutral-300)] px-2 py-0.5">{exercise.equipmentLabel}</span>
        <span className="rounded-full bg-[var(--neutral-100)] border border-[var(--neutral-300)] px-2 py-0.5">{exercise.recoveryHours}h recovery</span>
      </div>

      {expanded && (
        <div id={`exercise-details-${exercise.id}`} className="mt-3 border-t border-[var(--neutral-200)] pt-3 space-y-2">
          <p className="text-[12px] text-[var(--neutral-600)]"><span className="text-[var(--neutral-500)]">Form cue:</span> {exercise.formCue}</p>
          <p className="text-[12px] text-[var(--neutral-600)]"><span className="text-[var(--neutral-500)]">Why:</span> {exercise.rationale}</p>
          <p className="text-[12px] text-[var(--neutral-600)]">
            <span className="text-[var(--neutral-500)]">Superset with:</span>{' '}
            {exercise.antagonistPairs.map((id) => exerciseMap[id]).filter((partner) => partner && sameSupersetStation(exercise, partner)).map((partner) => partner.name).join(', ') || '—'}
          </p>

          <div className="grid grid-cols-2 gap-2">
            <DefaultField label="Sets" value={draftSets} onChange={setDraftSets} min="1" step="1" />
            <label className="rounded-[8px] bg-[var(--neutral-100)] p-2 block">
              <span className="text-[10px] text-[var(--neutral-500)]">Reps (min–max)</span>
              <div className="mt-0.5 flex items-center gap-1">
                <input
                  type="number"
                  inputMode="decimal"
                  min="1"
                  step="1"
                  value={draftRepMin}
                  onChange={(e) => setDraftRepMin(e.target.value)}
                  className="w-full min-w-0 bg-transparent text-[13px] font-semibold text-[var(--neutral-800)] focus:outline-none"
                />
                <span className="text-[var(--neutral-500)]">–</span>
                <input
                  type="number"
                  inputMode="decimal"
                  min="1"
                  step="1"
                  value={draftRepMax}
                  onChange={(e) => setDraftRepMax(e.target.value)}
                  className="w-full min-w-0 bg-transparent text-[13px] font-semibold text-[var(--neutral-800)] focus:outline-none"
                />
              </div>
            </label>
            <DefaultField label="Weight (lb)" value={draftWeight} onChange={setDraftWeight} min="0" step="0.5" />
            <DefaultField label="Rest (s)" value={draftRest} onChange={setDraftRest} min="0" step="1" />
          </div>

          {note && <p className="text-[12px] text-[var(--neutral-600)] italic">"{note}"</p>}
          {saveError && <StatusMessage tone="danger">{saveError}</StatusMessage>}

          <Button variant="secondary" size="sm" onClick={saveQuick} disabled={!isDirty || savingDefaults}>
            {savingDefaults ? 'Saving…' : justSaved && !isDirty ? 'Saved' : 'Save defaults'}
          </Button>
        </div>
      )}
    </div>
  );
}

const EMPTY_ADD_FORM = {
  name: '',
  equipment: '',
  pattern: '',
  primary: '',
  secondary: '',
  sets: '3',
  repMin: '8',
  repMax: '12',
  restSeconds: '90',
  workingWeight: '',
  notes: '',
  cue: '',
};

function AddExerciseField({ label, children, span2 = false }) {
  return (
    <label className={`text-[12px] text-[var(--neutral-600)] ${span2 ? 'col-span-2' : ''}`}>
      {label}
      {children}
    </label>
  );
}

function AddExerciseForm({ value, onChange, onSubmit, onCancel, saving, error }) {
  const set = (field) => (event) => onChange({ ...value, [field]: event.target.value });
  const inputClass = 'mt-1 w-full h-8 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--paper-50)] px-2 text-[13px] text-[var(--neutral-800)]';

  return (
    <div className="rounded-[14px] border border-[var(--neutral-200)] bg-[var(--neutral-50)] p-3 space-y-2">
      <h3 className="text-[14px] font-semibold text-[var(--neutral-700)]">Add your own exercise</h3>
      <div className="grid grid-cols-2 gap-2">
        <AddExerciseField label="Name" span2>
          <input value={value.name} onChange={set('name')} placeholder="e.g. Incline DB Press" className={inputClass} />
        </AddExerciseField>
        <AddExerciseField label="Movement pattern">
          <input value={value.pattern} onChange={set('pattern')} placeholder="e.g. Horizontal Push" className={inputClass} />
        </AddExerciseField>
        <AddExerciseField label="Equipment">
          <input value={value.equipment} onChange={set('equipment')} placeholder="e.g. Dumbbell" className={inputClass} />
        </AddExerciseField>
        <AddExerciseField label="Primary muscles">
          <input value={value.primary} onChange={set('primary')} placeholder="Chest, Triceps" className={inputClass} />
        </AddExerciseField>
        <AddExerciseField label="Secondary muscles">
          <input value={value.secondary} onChange={set('secondary')} placeholder="Front Delt" className={inputClass} />
        </AddExerciseField>
        <AddExerciseField label="Sets">
          <input type="number" min="1" value={value.sets} onChange={set('sets')} className={inputClass} />
        </AddExerciseField>
        <AddExerciseField label="Rest (seconds)">
          <input type="number" min="0" value={value.restSeconds} onChange={set('restSeconds')} className={inputClass} />
        </AddExerciseField>
        <AddExerciseField label="Reps (min)">
          <input type="number" min="1" value={value.repMin} onChange={set('repMin')} className={inputClass} />
        </AddExerciseField>
        <AddExerciseField label="Reps (max)">
          <input type="number" min="1" value={value.repMax} onChange={set('repMax')} className={inputClass} />
        </AddExerciseField>
        <AddExerciseField label="Starting weight (lb, optional)">
          <input type="number" min="0" value={value.workingWeight} onChange={set('workingWeight')} className={inputClass} />
        </AddExerciseField>
        <AddExerciseField label="Form cue (optional)" span2>
          <input value={value.cue} onChange={set('cue')} className={inputClass} />
        </AddExerciseField>
        <AddExerciseField label="Notes (optional)" span2>
          <input value={value.notes} onChange={set('notes')} className={inputClass} />
        </AddExerciseField>
      </div>

      {error && <StatusMessage tone="danger">{error}</StatusMessage>}

      <div className="flex items-center gap-2 pt-1">
        <Button size="sm" onClick={onSubmit} disabled={saving}>
          {saving ? 'Saving…' : 'Add exercise'}
        </Button>
        <Button variant="secondary" size="sm" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export default function ExerciseLibrary() {
  const [patternFilter, setPatternFilter] = useState(null);
  const [equipmentFilter, setEquipmentFilter] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [exerciseLibrary, setExerciseLibrary] = useState([]);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [libraryError, setLibraryError] = useState(null);
  const [overrides, setOverrides] = useState(() => getExerciseOverrides());
  const [syncError, setSyncError] = useState(null);
  const [savingPreferenceByExercise, setSavingPreferenceByExercise] = useState({});
  const [savingFavoriteByExercise, setSavingFavoriteByExercise] = useState({});
  const [showAddForm, setShowAddForm] = useState(false);
  const [addForm, setAddForm] = useState(EMPTY_ADD_FORM);
  const [addSaving, setAddSaving] = useState(false);
  const [addError, setAddError] = useState(null);

  useEffect(() => {
    let cancelled = false;

    async function loadExerciseLibrary() {
      try {
        const response = await getExerciseLibrary();
        if (cancelled) return;
        setExerciseLibrary(normalizeBackendExercises(response));
        setLibraryError(null);
      } catch (error) {
        if (cancelled) return;
        setExerciseLibrary([]);
        setLibraryError(error?.message || 'Failed to load exercise library.');
      } finally {
        if (!cancelled) setLibraryLoading(false);
      }
    }

    loadExerciseLibrary();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function syncPreferencesFromBackend() {
      try {
        const preferences = await listExercisePreferences();
        if (cancelled) return;
        const merged = mergePreferenceOverrides(getExerciseOverrides(), preferences);
        replaceExerciseOverrides(merged);
        setOverrides(merged);
        setSyncError(null);
      } catch (error) {
        if (cancelled) return;
        setSyncError(error?.message || 'Failed to sync exercise preferences.');
      }
    }

    syncPreferencesFromBackend();
    return () => {
      cancelled = true;
    };
  }, []);

  const movementPatterns = useMemo(
    () => [...new Set(exerciseLibrary.map((exercise) => exercise.movementPattern))],
    [exerciseLibrary],
  );
  const equipmentTypes = useMemo(
    () => [...new Set(exerciseLibrary.map((exercise) => exercise.equipment))],
    [exerciseLibrary],
  );
  const exerciseMap = useMemo(
    () => Object.fromEntries(exerciseLibrary.map((exercise) => [exercise.id, exercise])),
    [exerciseLibrary],
  );

  const handleCreateExercise = useCallback(async () => {
    const name = addForm.name.trim();
    if (!name) {
      setAddError('Name is required.');
      return;
    }
    setAddSaving(true);
    setAddError(null);
    try {
      const payload = {
        name,
        equipment: addForm.equipment.trim(),
        pattern: addForm.pattern.trim(),
        primary: addForm.primary.split(',').map((m) => m.trim()).filter(Boolean),
        secondary: addForm.secondary.split(',').map((m) => m.trim()).filter(Boolean),
        sets: Math.max(1, Number(addForm.sets) || 3),
        rep_range: [Number(addForm.repMin) || 8, Number(addForm.repMax) || 12],
        working_weight: addForm.workingWeight === '' ? null : Number(addForm.workingWeight),
        rest_seconds: Math.max(0, Number(addForm.restSeconds) || 90),
        notes: addForm.notes.trim(),
        cue: addForm.cue.trim(),
      };
      const created = await createExercise(payload);
      const normalized = normalizeBackendExercise(created);
      setExerciseLibrary((prev) => [normalized, ...prev]);
      setAddForm(EMPTY_ADD_FORM);
      setShowAddForm(false);
    } catch (error) {
      setAddError(error?.message || 'Failed to add exercise.');
    } finally {
      setAddSaving(false);
    }
  }, [addForm]);

  const saveDefaults = useCallback(async (exerciseId, patch) => {
    setSyncError(null);
    try {
      await updateExerciseMetadata(exerciseId, toMetadataUpdatePayload(patch));
      const updated = setExerciseOverride(exerciseId, patch);
      setOverrides({ ...updated });
      return true;
    } catch (error) {
      setSyncError(error?.message || 'Failed to save exercise defaults.');
      return false;
    }
  }, []);

  const toggleFavorite = useCallback(async (exerciseId, favorite) => {
    setSavingFavoriteByExercise((prev) => ({ ...prev, [exerciseId]: true }));
    setSyncError(null);
    try {
      const saved = await updateExerciseMetadata(exerciseId, { favorite });
      setExerciseLibrary((prev) => prev.map((exercise) => exercise.id === exerciseId
        ? { ...exercise, favorite: saved.favorite } : exercise));
    } catch (error) {
      setSyncError(error?.message || 'Failed to save weekly favorite.');
    } finally {
      setSavingFavoriteByExercise((prev) => ({ ...prev, [exerciseId]: false }));
    }
  }, []);

  const toggleEnabled = useCallback(async (exerciseId, nextEnabled) => {
    const previous = JSON.parse(JSON.stringify(getExerciseOverrides() || {}));
    const optimistic = setExerciseOverride(exerciseId, { isEnabled: nextEnabled });
    setOverrides({ ...optimistic });
    setSyncError(null);
    setSavingPreferenceByExercise((prev) => ({ ...prev, [exerciseId]: true }));

    try {
      await updateExercisePreference(exerciseId, nextEnabled);
    } catch (error) {
      replaceExerciseOverrides(previous);
      setOverrides({ ...previous });
      setSyncError(error?.message || 'Failed to update exercise preference.');
    } finally {
      setSavingPreferenceByExercise((prev) => {
        const next = { ...prev };
        delete next[exerciseId];
        return next;
      });
    }
  }, []);

  const filtered = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return exerciseLibrary.filter((exercise) => {
      if (patternFilter && exercise.movementPattern !== patternFilter) return false;
      if (equipmentFilter && exercise.equipment !== equipmentFilter) return false;
      if (query) {
        const searchableText = [
          exercise.name,
          ...exercise.primaryMuscles.map(getMuscleLabel),
          getMovementPatternLabel(exercise.movementPattern),
          exercise.equipmentLabel,
        ]
          .join(' ')
          .toLowerCase();
        if (!searchableText.includes(query)) return false;
      }
      return true;
    });
  }, [patternFilter, equipmentFilter, searchQuery, exerciseLibrary]);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <ExerciseLibrarySearch value={searchQuery} onValueChange={setSearchQuery} />
        <Button
          size="sm"
          className="whitespace-nowrap"
          onClick={() => {
            setAddError(null);
            setShowAddForm((v) => !v);
          }}
        >
          {showAddForm ? 'Close' : '+ Add exercise'}
        </Button>
      </div>

      {showAddForm && (
        <AddExerciseForm
          value={addForm}
          onChange={setAddForm}
          onSubmit={handleCreateExercise}
          onCancel={() => {
            setShowAddForm(false);
            setAddError(null);
          }}
          saving={addSaving}
          error={addError}
        />
      )}

      <div className="space-y-2">
        {libraryLoading && (
          <StatusMessage>Loading exercise library...</StatusMessage>
        )}
        {!libraryLoading && !libraryError && !exerciseLibrary.length && (
          <StatusMessage>No exercises yet. Add an exercise to start building your library.</StatusMessage>
        )}
        <p className="jk-mono-label text-[11px] text-[var(--neutral-500)]">Movement</p>
        <div className="flex flex-wrap gap-1.5">
          <FilterChip label="All" active={!patternFilter} onClick={() => setPatternFilter(null)} />
          {movementPatterns.map((pattern) => (
            <FilterChip
              key={pattern}
              label={getMovementPatternLabel(pattern)}
              active={patternFilter === pattern}
              onClick={() => setPatternFilter(patternFilter === pattern ? null : pattern)}
            />
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <p className="jk-mono-label text-[11px] text-[var(--neutral-500)]">Equipment</p>
        <div className="flex flex-wrap gap-1.5">
          <FilterChip label="All" active={!equipmentFilter} onClick={() => setEquipmentFilter(null)} />
          {equipmentTypes.map((equipment) => (
            <FilterChip
              key={equipment}
              label={getEquipmentLabel(equipment)}
              active={equipmentFilter === equipment}
              onClick={() => setEquipmentFilter(equipmentFilter === equipment ? null : equipment)}
            />
          ))}
        </div>
      </div>

      {libraryError && (
        <StatusMessage tone="danger">Exercise library sync error: {libraryError}</StatusMessage>
      )}
      {syncError && (
        <StatusMessage tone="danger">Preference sync error: {syncError}</StatusMessage>
      )}

      <p className="text-[12px] text-[var(--neutral-600)]">Favorite exercises get priority once each week, with room reserved in their muscle targets. Recovery and enabled settings still apply.</p>
      <div className="space-y-2">
        {filtered.map((exercise) => (
          <ExerciseCard
            key={exercise.id}
            exercise={exercise}
            exerciseMap={exerciseMap}
            override={overrides[exercise.id]}
            onSaveDefaults={saveDefaults}
            onToggleFavorite={toggleFavorite}
            savingFavorite={Boolean(savingFavoriteByExercise[exercise.id])}
            onToggleEnabled={toggleEnabled}
            savingPreference={Boolean(savingPreferenceByExercise[exercise.id])}
          />
        ))}
      </div>
    </div>
  );
}
