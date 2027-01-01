import React from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ArrowUpDown } from 'lucide-react';

export default function SortSelect({ value, onChange, options, ariaLabel = 'Sort library' }) {
  const entries = Array.isArray(options)
    ? options.map((opt) => (Array.isArray(opt) ? opt : [opt.value ?? opt.id, opt.label]))
    : Object.entries(options || {});
  const activeLabel = entries.find(([key]) => key === value)?.[1] ?? '';

  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="fridge-pill fridge-sort" aria-label={ariaLabel}>
        <ArrowUpDown aria-hidden="true" />
        <SelectValue>{activeLabel}</SelectValue>
      </SelectTrigger>
      <SelectContent className="fridge-vod-surface fridge-select-content">
        {entries.map(([key, label]) => (
          <SelectItem key={key} value={key}>{label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
