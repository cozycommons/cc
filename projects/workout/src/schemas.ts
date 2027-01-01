import { z } from 'zod';
import { groups, targets, timestamp } from './repository';

function numericInput(kind: 'int' | 'float') {
  return z.transform((input, ctx) => {
    const numeric = typeof input === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(input.trim())
      ? Number(input) : typeof input === 'boolean' ? Number(input) : input;
    if (typeof numeric === 'number' && Number.isFinite(numeric) && (kind === 'float' || Number.isInteger(numeric))) return numeric;
    const type = typeof input === 'string' && typeof numeric !== 'number' ? `${kind}_parsing`
      : typeof numeric === 'number' && kind === 'int' ? 'int_from_float'
      : typeof numeric === 'number' ? 'finite_number' : `${kind}_type`;
    const integerMessage = 'Input should be a valid integer';
    const numberMessage = 'Input should be a valid number';
    const message = {
      int_parsing: integerMessage + ', unable to parse string as an integer',
      int_from_float: integerMessage + ', got a number with a fractional part',
      int_type: integerMessage,
      float_parsing: numberMessage + ', unable to parse string as a number',
      float_type: numberMessage,
      finite_number: 'Input should be a finite number',
    }[type];
    ctx.addIssue({ code: 'custom', message, params: { type } });
    return z.NEVER;
  });
}
export const integer = (min?: number, max?: number) => {
  let schema = z.number();
  if (min !== undefined) schema = schema.min(min);
  if (max !== undefined) schema = schema.max(max);
  return numericInput('int').pipe(schema);
};
const decimal = (minimum: number, exclusive = false) => numericInput('float').pipe(
  exclusive ? z.number().gt(minimum) : z.number().min(minimum));
function parseDate(kind: 'date' | 'datetime') {
  return z.transform((input, ctx) => {
    let value = typeof input === 'string' ? input.replace(' ', 'T') : '';
    if (typeof input === 'number' && Number.isFinite(input)) {
      const ms = Math.abs(input) > 2e10 ? input : input * 1000;
      if (Math.abs(ms) <= 8.64e15) value = new Date(ms).toISOString();
    }
    const prefix = value.slice(0, 10);
    const validDate = z.iso.date().safeParse(prefix).success;
    if (validDate && value.length === 10) return kind === 'date' ? value : value + 'T00:00:00';
    if (validDate && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && Number.isFinite(timestamp(value))) {
      if (kind === 'datetime') return value.replace(
        /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?!:\d)/, '$1:00',
      ).replace(/\.(\d+)(?=Z$|[+-]\d\d:\d\d$|$)/, (_, frac: string) => {
        const micros = frac.slice(0, 6).padEnd(6, '0');
        return Number(micros) ? '.' + micros : '';
      }).replace(/\+00:00$/, 'Z');
      if (/T00:00(?::00(?:\.0+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(value)) return prefix;
      ctx.addIssue({ code: 'custom', message: 'Datetimes provided to dates should have zero time - e.g. be exact dates',
        params: { type: 'date_from_datetime_inexact' } });
      return z.NEVER;
    }
    const error = value.length < 10 ? 'input is too short'
      : /^\d{4}-\d{2}-\d{2}/.test(value) && !validDate ? 'day value is outside expected range'
      : 'invalid character in year';
    const type = kind === 'date' ? 'date_from_datetime_parsing' : 'datetime_from_date_parsing';
    const description = kind === 'date' ? 'date or datetime' : 'datetime or date';
    ctx.addIssue({ code: 'custom', message: `Input should be a valid ${description}, ${error}`, params: { type, ctx: { error } } });
    return z.NEVER;
  });
}
export const date = parseDate('date');
const dateTime = parseDate('datetime');
const nullableDateTime = dateTime.nullable().default(null);
const text = z.string().default('');
const textList = z.array(z.string()).default([]);
const dictionary = z.record(z.string(), z.unknown());
const budget = z.enum(['low', 'medium', 'high']).default('low');
const activity = z.enum(['run', 'muay_thai', 'lift', 'rest']);
const sessionType = z.enum(['technical', 'sparring', 'conditioning']).nullable().default(null);
const bool = z.preprocess(input => {
  if (typeof input !== 'string' && typeof input !== 'number') return input;
  const value = String(input).toLowerCase();
  if (['1', 'true', 't', 'y', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'f', 'n', 'no', 'off'].includes(value)) return false;
  return input;
}, z.boolean());
const repRange = z.array(integer()).length(2).refine(
  values => values.length !== 2 || (values[0] >= 1 && values[1] >= values[0]), 'rep_range must contain a positive minimum no greater than the maximum',
);
export const createExercise = z.object({
  name: z.string().min(1), equipment: text, pattern: text, primary: textList, secondary: textList,
  sets: integer(1).default(3), rep_range: repRange.default([8, 12]), working_weight: decimal(0).nullable().default(null),
  rest_seconds: integer(0).default(90), recovery_hours: integer(0).default(48), notes: text, cue: text,
});
export const override = z.object({
  favorite: bool.nullish(), default_sets: integer(1).nullish(), rep_range: repRange.nullish(),
  working_weight: decimal(0).nullish(), weight_unit: z.string().nullish(), rest_seconds: integer(0).nullish(), notes: z.string().nullish(),
});
export const preferences = z.object({ exercise_id: z.string(), is_enabled: bool });
export const profile = z.object({ disabled_exercise_ids: textList, working_time_per_set_seconds: integer(1).default(90) });
export const settings = profile.omit({ disabled_exercise_ids: true }).extend({
  weekly_set_targets: z.record(z.string(), integer()).superRefine((weekly, ctx) => {
    for (const [group, count] of Object.entries(weekly)) {
      const message = !groups.includes(group) ? `Unknown muscle group: ${group}`
        : count < 1 || count > 50 ? `weekly_set_targets['${group}'] must be between 1 and 50` : undefined;
      if (message) {
        ctx.addIssue({ code: 'custom', message });
        break;
      }
    }
  }).default(targets),
});
export const active = z.object({
  session_id: z.string(), session: dictionary, progress: dictionary.default({}),
  writer_id: z.uuid().optional(), revision: z.number().int().positive().optional(),
});
const completedSet = z.object({
  exercise_id: z.string(), set_number: integer(1), weight: decimal(0).nullable().default(null),
  weight_unit: z.string().default('lb'), reps: integer(0).default(0), target_weight: decimal(0).nullable().default(null),
  target_reps: integer(0).default(0),
});
export const complete = z.object({
  session_id: z.string(), completed_sets: z.array(completedSet), started_at: dateTime, finished_at: dateTime,
  date, note: text, time_budget: budget, exercise_notes: z.record(z.string(), z.string()).default({}),
});
const activityBase = z.object({ date, start_time: nullableDateTime, note: text });
export const run = activityBase.extend({
  distance: decimal(0, true), distance_unit: z.enum(['miles', 'km']).default('miles'),
  duration_minutes: decimal(0, true),
});
export const thai = activityBase.extend({ duration_minutes: integer(1), session_type: sessionType });
export const editActivity = activityBase.extend({
  activity_type: activity, duration_minutes: decimal(0).nullish(),
  session_id: z.string().nullable().default(null), distance: decimal(0).nullable().default(null),
  distance_unit: z.string().nullable().default(null), session_type: sessionType,
  started_at: z.unknown().optional(), finished_at: z.unknown().optional(), completed_sets: z.unknown().optional(),
});
export const month = z.object({ year: integer(1, 9999), month: integer(1, 12) });
export const week = z.object({ reference_date: date });
export const activityQuery = z.object({
  limit: integer(1, 200).optional(), start_date: date.optional(), end_date: date.optional(), activity_type: z.string().optional(),
});
export const preview = z.object({ time_budget: budget, tomorrow_activities: z.array(activity).default([]) });
const swap = z.object({ session_id: z.string(), block_index: integer() });
export const alternatives = swap.extend({ exercise_id: z.string() });
export const applySwap = swap.extend({ old_exercise_id: z.string(), new_exercise_id: z.string() });

export class ApiError extends Error {
  constructor(readonly status: number, readonly detail: unknown) { super(typeof detail === 'string' ? detail : 'Invalid request'); }
}

export function validated<T>(schema: z.ZodType<T>, input: unknown, source = 'body'): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new ApiError(422, result.error.issues.map(issue => {
    let value: unknown = input;
    for (const key of issue.path) {
      value = typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
    }
    const loc = [source, ...issue.path];
    const error = (type: string, msg: string, ctx?: object) => ({ type, loc, msg, input: value ?? null, ...(ctx ? { ctx } : {}) });
    if (value === undefined && (issue.code === 'invalid_type' || (issue.code === 'custom' && issue.params?.type))) {
      return { type: 'missing', loc, msg: 'Field required', input: issue.path.length ? input : null };
    }
    if (issue.code === 'invalid_type') {
      const messages: Record<string, [string, string]> = {
        string: ['string_type', 'Input should be a valid string'],
        object: ['dict_type', 'Input should be a valid dictionary'],
        array: ['list_type', 'Input should be a valid list'],
        integer: ['int_from_float', 'Input should be a valid integer, got a number with a fractional part'],
        number: ['float_parsing', 'Input should be a valid number, unable to parse string as a number'],
        boolean: ['bool_parsing', 'Input should be a valid boolean, unable to interpret input'],
      };
      return error(...(messages[issue.expected] ?? ['value_error', issue.message]));
    }
    if (issue.code === 'invalid_value') {
      const values = issue.values.map(option => `'${String(option)}'`);
      const expected = values.length < 2 ? values[0] : `${values.slice(0, -1).join(', ')} or ${values.at(-1)}`;
      return error('literal_error', `Input should be ${expected}`, { expected });
    }
    if ((issue.code === 'too_small' || issue.code === 'too_big') && issue.origin === 'number') {
      const min = issue.code === 'too_small';
      const bound = min ? issue.minimum : issue.maximum;
      const key = min ? (issue.inclusive ? 'ge' : 'gt') : (issue.inclusive ? 'le' : 'lt');
      const relation = min ? 'greater' : 'less';
      return error(`${relation}_than${issue.inclusive ? '_equal' : ''}`,
        `Input should be ${relation} than${issue.inclusive ? ' or equal to' : ''} ${bound}`, { [key]: bound });
    }
    if ((issue.code === 'too_small' || issue.code === 'too_big') && issue.origin === 'array' && Array.isArray(value)) {
      const short = issue.code === 'too_small';
      const size = short ? issue.minimum : issue.maximum;
      return error(short ? 'too_short' : 'too_long',
        `List should have at ${short ? 'least' : 'most'} ${size} items after validation, not ${value.length}`,
        { field_type: 'List', [short ? 'min_length' : 'max_length']: size, actual_length: value.length });
    }
    if (issue.code === 'too_small' && issue.origin === 'string') return error('string_too_short',
      `String should have at least ${issue.minimum} ${issue.minimum === 1 ? 'character' : 'characters'}`, { min_length: issue.minimum });
    if (issue.code === 'custom' && typeof issue.params?.type === 'string') {
      return error(issue.params.type, issue.message, issue.params.ctx);
    }
    if (issue.code === 'custom' && issue.message !== 'Invalid input') return error('value_error', `Value error, ${issue.message}`, { error: {} });
    return error(issue.code, issue.message);
  }));
}
