import React from 'react';
import { Field as FieldPrimitive, FieldDescription, FieldError, FieldLabel, useFieldControl } from '@ui-sdk/react/field';
import { Input, InputClear, InputGroup } from '@ui-sdk/react/input';
import { Textarea } from '@ui-sdk/react/textarea';
import { Search, X } from 'lucide-react';
import { buttonVariants } from './button.jsx';
import { cn } from './utils.js';

const controlClass =
  'min-h-11 w-full min-w-0 rounded-[var(--radius-md)] border border-input bg-card px-3 py-2 text-base text-card-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-invalid:border-[color:var(--danger-text)] disabled:cursor-not-allowed disabled:opacity-50';

export function SearchInput({
  className,
  inputClassName,
  clearLabel = 'Clear search',
  type = 'search',
  ...props
}) {
  return (
    <InputGroup className={cn(
      'flex min-h-11 w-full min-w-0 items-center gap-2 rounded-[var(--radius-md)] border border-input bg-card ps-3 text-card-foreground',
      'has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-ring has-[input[aria-invalid=true]]:border-[color:var(--danger-text)] data-disabled:opacity-50',
      className,
    )}>
      <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <Input
        {...props}
        type={type}
        className={cn(
          'min-h-11 min-w-0 flex-1 pe-3 text-base outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:appearance-none',
          inputClassName,
        )}
      />
      <InputClear aria-label={clearLabel} title={clearLabel} className={buttonVariants({ variant: 'ghost', size: 'icon' })}>
        <X className="size-4" aria-hidden="true" />
      </InputClear>
    </InputGroup>
  );
}

export function TextInput({ className, ...props }) {
  return <Input {...props} className={cn(controlClass, className)} />;
}

export function TextArea({ className, ...props }) {
  return <Textarea {...props} className={cn(controlClass, 'min-h-24 resize-y', className)} />;
}

export function Select({ className, ...props }) {
  const field = useFieldControl();
  const selectProps = { name: field?.name, ...props, className: cn(controlClass, className) };
  return <select {...(field ? field.props(selectProps) : selectProps)} />;
}

export function Field({ label, description, error, invalid = error ? true : undefined, className, children, ...props }) {
  return (
    <FieldPrimitive {...props} invalid={invalid} className={cn('grid gap-1.5', className)}>
      {label && <FieldLabel className="text-sm font-semibold">{label}</FieldLabel>}
      {children}
      {description && <FieldDescription className="text-sm text-muted-foreground">{description}</FieldDescription>}
      <FieldError className="text-sm text-[color:var(--danger-text)]">{error || undefined}</FieldError>
    </FieldPrimitive>
  );
}
