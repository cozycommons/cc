import { readFileSync } from 'node:fs';

export const schema = JSON.parse(readFileSync(new URL('../schema.json', import.meta.url), 'utf8'));

const isType = (type, value) => ({
  string: typeof value === 'string', number: Number.isFinite(value), integer: Number.isInteger(value), null: value === null, array: Array.isArray(value),
}[type]);

// Checks the few JSON Schema keywords that schema.json uses.
export function problems(name, event) {
  const { properties, required } = schema[name];
  const found = required.filter((key) => event[key] === undefined).map((key) => `${key} is missing`);
  for (const [key, value] of Object.entries(event)) {
    if (value === undefined) continue;
    const rule = properties[key];
    if (!rule) { found.push(`${key} is not in the schema`); continue; }
    if (value === null && rule.type?.includes('null')) continue;
    if (rule.type && ![rule.type].flat().some((type) => isType(type, value))) found.push(`${key} has the wrong type`);
    if ('const' in rule && value !== rule.const) found.push(`${key} is not ${rule.const}`);
    if (rule.pattern && !new RegExp(rule.pattern).test(value)) found.push(`${key} does not match`);
    const allowed = rule.enum ?? (rule['x-enum'] && schema[rule['x-enum']]);
    if (allowed && !allowed.includes(value)) found.push(`${key} is not one of the known values`);
    if (value?.length > (rule.maxLength ?? rule.maxItems)) found.push(`${key} is too long`);
    if (rule.items && Array.isArray(value) && value.some((each) => !isType(rule.items.type, each) || each.length > rule.items.maxLength)) found.push(`${key} has a wrong item`);
    if (value < rule.minimum || value > rule.maximum) found.push(`${key} is out of range`);
  }
  return found;
}
