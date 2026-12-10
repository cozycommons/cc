import { ChevronDown, Plus, SlidersHorizontal, Star } from 'lucide-react';
import { sameSupersetStation } from './sessionModel';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { Badge } from '../components/ui/badge.jsx';
import { Button, IconButton } from '../components/ui/button.jsx';
import { Card } from '../components/ui/card.jsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible.jsx';
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '../components/ui/dialog.jsx';
import { Field, SearchInput, TextInput } from '../components/ui/input.jsx';
import { StatusMessage } from '../components/ui/status-message.jsx';
import { Switch } from '../components/ui/switch.jsx';
import { Toggle } from '../components/ui/toggle.jsx';

export function ExerciseLibrarySearch({ value, onValueChange }) {
  return (
    <SearchInput
      id="exercise-library-search"
      aria-label="Search exercise library"
      clearLabel="Clear library search"
      placeholder="Search exercises"
      value={value}
      onValueChange={onValueChange}
    />
  );
}

function mergePreferenceOverrides(baseOverrides, preferences) {
  const merged = { ...baseOverrides };
  for (const pref of preferences || []) {
    const exerciseId = pref?.exercise_id;
    if (!exerciseId) continue;
    merged[exerciseId] = {
      ...merged[exerciseId],
      isEnabled: pref.is_enabled !== false,
    };
  }
  return merged;
}

function toMetadataUpdatePayload(patch) {
  const repRange = Array.isArray(patch?.repRange)
    ? patch.repRange.map((value) => Number(value)).filter((value) => Number.isFinite(value))
    : null;
  const workingWeight = patch?.seedWeight == null ? null : Number(patch.seedWeight);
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

const DEFAULT_FIELDS = [
  { key: 'sets', label: 'Sets', min: 1 },
  { key: 'repMin', label: 'Min reps', min: 1 },
  { key: 'repMax', label: 'Max reps', min: 1 },
  { key: 'weight', label: 'Weight (lb)', min: 0, decimal: true },
  { key: 'rest', label: 'Rest (s)', min: 0 },
];

function validateDefaults(values) {
  const { sets, repMin, repMax, weight, rest } = values;
  if (!Number.isInteger(sets) || sets < 1) return { field: 'sets', message: 'Enter a positive whole number.' };
  if (!Number.isInteger(repMin) || repMin < 1) return { field: 'repMin', message: 'Enter a positive whole number.' };
  if (!Number.isInteger(repMax) || repMax < repMin) return { field: 'repMax', message: 'Enter a whole number at least as large as Min reps.' };
  if (weight !== null && (!Number.isFinite(weight) || weight < 0)) return { field: 'weight', message: 'Enter a weight of 0 or more.' };
  if (!Number.isInteger(rest) || rest < 0) return { field: 'rest', message: 'Enter a whole number of seconds (0 or more).' };
  return null;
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
  const [draft, setDraft] = useState({});
  const [justSaved, setJustSaved] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const current = override || {};
  const repRange = current.repRange ?? exercise.repRange;
  const note = current.notes ?? exercise.notes;
  const isEnabled = current.isEnabled !== false;
  const savedWeight = current.seedWeight === undefined ? exercise.seedWeight : current.seedWeight;
  const saved = {
    sets: String(current.defaultSets ?? exercise.defaultSets ?? ''),
    repMin: String(repRange?.[0] ?? ''),
    repMax: String(repRange?.[1] ?? ''),
    weight: String(savedWeight ?? ''),
    rest: String(current.restSeconds ?? exercise.restSeconds ?? ''),
  };
  const draftValues = { ...saved, ...draft };
  const isDirty = Object.keys(draft).some((key) => draft[key] !== saved[key]);
  const detailsId = `exercise-details-${exercise.id}`;

  const saveDefaults = async (event) => {
    event.preventDefault();
    if (!isDirty || savingDefaults) return;
    const values = {
      sets: Number(draftValues.sets),
      repMin: Number(draftValues.repMin),
      repMax: Number(draftValues.repMax),
      weight: draftValues.weight.trim() === '' ? null : Number(draftValues.weight),
      rest: Number(draftValues.rest),
    };
    const validationError = validateDefaults(values);
    setSaveError(validationError);
    if (validationError) return;

    setSavingDefaults(true);
    try {
      await onSaveDefaults(exercise.id, {
        defaultSets: values.sets,
        repRange: [values.repMin, values.repMax],
        seedWeight: values.weight,
        restSeconds: values.rest,
        notes: note,
      });
      setDraft({});
      setJustSaved(true);
    } catch (error) {
      setSaveError({ message: error?.message || 'Could not save exercise defaults.' });
    } finally {
      setSavingDefaults(false);
    }
  };

  return (
    <Card className="gap-2 p-3">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div className="min-w-0 flex-[1_1_10rem]">
          <h2 className="text-base leading-tight font-semibold wrap-break-word">{exercise.name}</h2>
          {exercise.primaryMuscles.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1">
              {exercise.primaryMuscles.map((muscle) => <Badge key={muscle}>{getMuscleLabel(muscle)}</Badge>)}
            </div>
          )}
          <p className="jk-mono mt-1 text-xs tabular-nums text-muted-foreground">
            {exercise.equipmentLabel} · {exercise.movementPatternLabel} · {exercise.recoveryHours}h recovery
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Toggle
            className="border-transparent! bg-transparent px-0 data-pressed:bg-transparent [@media(hover:hover)]:data-pressed:hover:bg-secondary!"
            aria-label={`Favorite ${exercise.name}`}
            title="Favorite"
            pressed={exercise.favorite}
            disabled={savingFavorite}
            onPressedChange={(favorite) => onToggleFavorite(exercise.id, favorite)}
          >
            <Star size={16} fill={exercise.favorite ? 'currentColor' : 'none'} className={exercise.favorite ? 'text-[color:var(--warning-text)]' : undefined} aria-hidden="true" />
          </Toggle>
          <Switch
            checked={isEnabled}
            aria-label={`Enable ${exercise.name}`}
            title={isEnabled ? 'Enabled' : 'Disabled'}
            disabled={savingPreference}
            onCheckedChange={(enabled) => onToggleEnabled(exercise.id, enabled)}
          />
          <IconButton
            aria-expanded={expanded}
            aria-controls={detailsId}
            aria-label={`Edit defaults for ${exercise.name}`}
            title="Edit defaults"
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronDown
              size={18}
              className={`transition-transform duration-(--duration-fast) motion-reduce:transition-none ${expanded ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </IconButton>
        </div>
      </div>

      <form id={detailsId} hidden={!expanded} className="border-t border-border pt-3" onSubmit={saveDefaults} noValidate>
        <div className="grid gap-2 text-sm text-muted-foreground">
          {exercise.formCue && <p><strong className="text-foreground">Form cue</strong> · {exercise.formCue}</p>}
          {exercise.rationale && <p>{exercise.rationale}</p>}
          <p>
            <strong className="text-foreground">Superset with</strong>{' · '}
            {exercise.antagonistPairs.map((id) => exerciseMap[id]).filter((partner) => partner && sameSupersetStation(exercise, partner)).map((partner) => partner.name).join(', ') || '—'}
          </p>
          {note && <p className="italic">{note}</p>}
        </div>

        <fieldset disabled={savingDefaults} className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
          {DEFAULT_FIELDS.map(({ key, label, min, decimal }) => {
            const invalid = saveError?.field === key;
            const errorId = `${detailsId}-${key}-error`;
            return (
              <Field key={key} label={label} name={key} invalid={invalid}>
                <TextInput
                  type="number"
                  inputMode={decimal ? 'decimal' : 'numeric'}
                  min={min}
                  step={decimal ? 'any' : 1}
                  value={draftValues[key]}
                  aria-describedby={invalid ? errorId : undefined}
                  onValueChange={(value) => {
                    setDraft((previous) => ({ ...previous, [key]: value }));
                    setSaveError(null);
                    setJustSaved(false);
                  }}
                />
                {invalid && <StatusMessage id={errorId} tone="danger">{saveError.message}</StatusMessage>}
              </Field>
            );
          })}
        </fieldset>
        {saveError && !saveError.field && (
          <StatusMessage tone="danger" className="mt-2">{saveError.message}</StatusMessage>
        )}
        <Button type="submit" variant="secondary" className="mt-3" disabled={!isDirty || savingDefaults}>
          {savingDefaults ? 'Saving…' : justSaved ? 'Saved' : 'Save defaults'}
        </Button>
      </form>
    </Card>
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

const CREATE_FIELDS = [
  { key: 'name', label: 'Name', wide: true },
  { key: 'pattern', label: 'Movement pattern', placeholder: 'Horizontal Push' },
  { key: 'equipment', label: 'Equipment', placeholder: 'Dumbbell' },
  { key: 'primary', label: 'Primary muscles', placeholder: 'Chest, Triceps' },
  { key: 'secondary', label: 'Secondary muscles', placeholder: 'Front Delt' },
  { key: 'sets', label: 'Sets', min: 1 },
  { key: 'restSeconds', label: 'Rest (s)', min: 0 },
  { key: 'repMin', label: 'Min reps', min: 1 },
  { key: 'repMax', label: 'Max reps', min: 1 },
  { key: 'workingWeight', label: 'Starting weight (lb, optional)', min: 0, decimal: true, wide: true },
  { key: 'cue', label: 'Form cue (optional)', wide: true },
  { key: 'notes', label: 'Notes (optional)', wide: true },
];

function AddExerciseForm({ value, onChange, onSubmit, saving, error }) {
  return (
    <form className="grid min-h-0 gap-3 [grid-template-rows:minmax(0,1fr)_auto]" onSubmit={onSubmit}>
      <fieldset disabled={saving} className="grid min-w-0 grid-cols-2 gap-2 overflow-y-auto p-1">
        {CREATE_FIELDS.map(({ key, label, min, decimal, placeholder, wide }) => (
          <Field key={key} label={label} name={key} className={wide ? 'col-span-2' : undefined}>
            <TextInput
              type={min == null ? 'text' : 'number'}
              inputMode={min == null ? undefined : decimal ? 'decimal' : 'numeric'}
              min={min}
              step={decimal ? 'any' : undefined}
              placeholder={placeholder}
              value={value[key]}
              onValueChange={(text) => onChange((previous) => ({ ...previous, [key]: text }))}
            />
          </Field>
        ))}
      </fieldset>
      <div className="grid gap-2">
        {error && <StatusMessage tone="danger">{error}</StatusMessage>}
        <div className="flex justify-end gap-2">
          <DialogClose type="button" disabled={saving}>Cancel</DialogClose>
          <Button type="submit" disabled={saving}>{saving ? 'Creating…' : 'Create'}</Button>
        </div>
      </div>
    </form>
  );
}

export default function ExerciseLibrary() {
  const [patternFilter, setPatternFilter] = useState(null);
  const [equipmentFilter, setEquipmentFilter] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [exerciseLibrary, setExerciseLibrary] = useState([]);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [libraryError, setLibraryError] = useState(null);
  const [retry, setRetry] = useState(0);
  const [overrides, setOverrides] = useState(() => getExerciseOverrides());
  const [syncError, setSyncError] = useState(null);
  const [savingPreferenceByExercise, setSavingPreferenceByExercise] = useState({});
  const [savingFavoriteByExercise, setSavingFavoriteByExercise] = useState({});
  const [showAddForm, setShowAddForm] = useState(false);
  const [addForm, setAddForm] = useState(EMPTY_ADD_FORM);
  const [addSaving, setAddSaving] = useState(false);
  const [addError, setAddError] = useState(null);
  const filterTriggerRef = useRef(null);

  useEffect(() => {
    let cancelled = false;

    async function loadExerciseLibrary() {
      setLibraryLoading(true);
      setLibraryError(null);
      try {
        const response = await getExerciseLibrary({ forceRefresh: retry > 0 });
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
  }, [retry]);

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

  const handleCreateExercise = useCallback(async (event) => {
    event.preventDefault();
    if (addSaving) return;
    const name = addForm.name.trim();
    if (!name) {
      setAddError('Name is required.');
      return;
    }
    if (Number(addForm.repMax || 12) < Number(addForm.repMin || 8)) {
      setAddError('Max reps must be at least as large as Min reps.');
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
        rest_seconds: addForm.restSeconds === '' ? 90 : Number(addForm.restSeconds),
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
  }, [addForm, addSaving]);

  const saveDefaults = useCallback(async (exerciseId, patch) => {
    await updateExerciseMetadata(exerciseId, toMetadataUpdatePayload(patch));
    setOverrides(setExerciseOverride(exerciseId, patch));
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
    const previousEnabled = getExerciseOverrides()[exerciseId]?.isEnabled;
    const optimistic = setExerciseOverride(exerciseId, { isEnabled: nextEnabled });
    setOverrides({ ...optimistic });
    setSyncError(null);
    setSavingPreferenceByExercise((prev) => ({ ...prev, [exerciseId]: true }));

    try {
      await updateExercisePreference(exerciseId, nextEnabled);
    } catch (error) {
      setOverrides(setExerciseOverride(exerciseId, { isEnabled: previousEnabled }));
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

  const activeFilterCount = Number(Boolean(patternFilter)) + Number(Boolean(equipmentFilter));
  const clearFilters = () => {
    setPatternFilter(null);
    setEquipmentFilter(null);
    filterTriggerRef.current?.focus();
  };
  const clearSearch = () => {
    setSearchQuery('');
    document.getElementById('exercise-library-search')?.focus();
  };

  return (
    <div className="grid gap-3">
      <Dialog
        open={showAddForm}
        onOpenChange={(open, details) => {
          if (!open && addSaving) {
            details.cancel();
            return;
          }
          setShowAddForm(open);
          setAddError(null);
        }}
      >
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="jk-display text-[32px] leading-none">Library</h1>
          <DialogTrigger size="md" variant="primary">
            <Plus size={18} aria-hidden="true" />
            New exercise
          </DialogTrigger>
        </header>
        <DialogBackdrop />
        <DialogContent className="grid-rows-[auto_minmax(0,1fr)] overflow-hidden">
          <DialogTitle>New exercise</DialogTitle>
          <AddExerciseForm
            value={addForm}
            onChange={setAddForm}
            onSubmit={handleCreateExercise}
            saving={addSaving}
            error={addError}
          />
        </DialogContent>
      </Dialog>

      <ExerciseLibrarySearch value={searchQuery} onValueChange={setSearchQuery} />

      {exerciseLibrary.length > 0 && (
        <Collapsible>
          <div className="flex flex-wrap items-center gap-1">
            <CollapsibleTrigger ref={filterTriggerRef} className="group">
              <SlidersHorizontal size={16} aria-hidden="true" />
              Filters
              {activeFilterCount > 0 && <Badge className="tabular-nums">{activeFilterCount}</Badge>}
              <ChevronDown size={16} className="transition-transform group-data-open:rotate-180 motion-reduce:transition-none" aria-hidden="true" />
            </CollapsibleTrigger>
            {activeFilterCount > 0 && <Button variant="ghost" onClick={clearFilters}>Clear filters</Button>}
          </div>
          <CollapsibleContent>
            <Card className="gap-3 p-3">
              <fieldset className="min-w-0">
                <legend className="mb-1.5 text-sm font-semibold">Movement pattern</legend>
                <div className="flex flex-wrap gap-1.5">
                  {movementPatterns.map((pattern) => (
                    <Toggle
                      key={pattern}
                      pressed={patternFilter === pattern}
                      onPressedChange={(pressed) => setPatternFilter(pressed ? pattern : null)}
                    >
                      {getMovementPatternLabel(pattern)}
                    </Toggle>
                  ))}
                </div>
              </fieldset>
              <fieldset className="min-w-0">
                <legend className="mb-1.5 text-sm font-semibold">Equipment</legend>
                <div className="flex flex-wrap gap-1.5">
                  {equipmentTypes.map((equipment) => (
                    <Toggle
                      key={equipment}
                      pressed={equipmentFilter === equipment}
                      onPressedChange={(pressed) => setEquipmentFilter(pressed ? equipment : null)}
                    >
                      {getEquipmentLabel(equipment)}
                    </Toggle>
                  ))}
                </div>
              </fieldset>
            </Card>
          </CollapsibleContent>
        </Collapsible>
      )}

      {libraryLoading && <StatusMessage live>Loading exercise library…</StatusMessage>}
      {libraryError && (
        <div className="grid justify-items-start gap-2">
          <StatusMessage tone="danger">Could not load the exercise library. {libraryError}</StatusMessage>
          <Button variant="secondary" onClick={() => setRetry((previous) => previous + 1)}>Retry</Button>
        </div>
      )}
      {syncError && <StatusMessage tone="danger">{syncError}</StatusMessage>}

      {!libraryLoading && !libraryError && exerciseLibrary.length === 0 && (
        <StatusMessage>Your library is empty. Select New exercise to add one.</StatusMessage>
      )}
      {!libraryLoading && !libraryError && exerciseLibrary.length > 0 && filtered.length === 0 && (
        <div className="grid gap-2">
          <StatusMessage live>No matching exercises.</StatusMessage>
          {searchQuery.trim() && (
            <Button className="justify-self-start" variant="secondary" onClick={clearSearch}>Clear search</Button>
          )}
        </div>
      )}
      {filtered.length > 0 && (
        <div className="grid gap-2">
          <p className="text-sm text-muted-foreground">
            Favorites get priority once a week. Recovery and enabled settings still apply.
          </p>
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
      )}
    </div>
  );
}
