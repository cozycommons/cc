import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Slot } from '@radix-ui/react-slot';
import { clsx } from 'clsx';

const BUTTON_VARIANTS = {
  default: 'bg-primary text-primary-foreground border border-transparent',
  destructive: 'bg-destructive text-primary-foreground border border-transparent hover:opacity-90',
  outline: 'bg-transparent text-foreground border border-border hover:bg-accent hover:text-accent-foreground',
  ghost: 'bg-transparent text-foreground border border-transparent hover:bg-accent hover:text-accent-foreground',
};

const BUTTON_SIZES = {
  default: 'min-h-11 px-4 py-2 text-sm',
  sm: 'min-h-8 px-2.5 py-1 text-xs',
  icon: 'h-9 w-9 p-0',
  'icon-sm': 'h-7 w-7 p-0',
};

export function Button({
  variant = 'default',
  size = 'default',
  asChild = false,
  className,
  ...props
}) {
  const Comp = asChild ? Slot : 'button';
  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={clsx(
        'inline-flex items-center justify-center gap-2 font-medium whitespace-nowrap transition-colors cursor-pointer disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0',
        BUTTON_VARIANTS[variant] ?? BUTTON_VARIANTS.default,
        BUTTON_SIZES[size] ?? BUTTON_SIZES.default,
        className,
      )}
      {...props}
    />
  );
}

export function Badge({ variant = 'default', className, ...props }) {
  return (
    <span
      data-slot="badge"
      data-variant={variant}
      className={clsx(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap [&_svg]:size-3',
        variant === 'outline'
          ? 'border border-border text-foreground'
          : 'bg-primary text-primary-foreground',
        className,
      )}
      {...props}
    />
  );
}

export function Input({ className, ...props }) {
  return (
    <input
      data-slot="input"
      className={clsx(
        'w-full border border-input px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground disabled:opacity-50',
        className,
      )}
      {...props}
    />
  );
}

export function Textarea({ className, ...props }) {
  return (
    <textarea
      data-slot="textarea"
      className={clsx(
        'w-full border border-input px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground disabled:opacity-50',
        className,
      )}
      {...props}
    />
  );
}

export function Field({ className, ...props }) {
  return <div data-slot="field" className={clsx('flex flex-col gap-1.5', className)} {...props} />;
}

export function FieldLabel({ className, ...props }) {
  return (
    <label
      data-slot="field-label"
      className={clsx('inline-flex items-center gap-2 text-sm font-medium text-foreground', className)}
      {...props}
    />
  );
}

export function FieldError({ className, ...props }) {
  return (
    <p
      data-slot="field-error"
      role="alert"
      className={clsx('text-sm text-destructive', className)}
      {...props}
    />
  );
}

export function Checkbox({ checked, onCheckedChange, className, ...props }) {
  return (
    <input
      type="checkbox"
      data-slot="checkbox"
      checked={Boolean(checked)}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
      className={clsx('h-4 w-4 rounded border border-input accent-primary cursor-pointer', className)}
      {...props}
    />
  );
}

const AvatarContext = createContext({ loaded: false, setLoaded: () => {} });

export function Avatar({ size = 'default', className, children, ...props }) {
  const [loaded, setLoaded] = useState(false);
  return (
    <AvatarContext.Provider value={{ loaded, setLoaded }}>
      <span
        data-slot="avatar"
        data-size={size}
        className={clsx(
          'relative inline-flex shrink-0 overflow-hidden rounded-full select-none',
          size === 'lg' ? 'h-10 w-10 text-sm' : 'h-8 w-8 text-xs',
          className,
        )}
        {...props}
      >
        {children}
      </span>
    </AvatarContext.Provider>
  );
}

export function AvatarImage({ src, alt = '', className, ...props }) {
  const { setLoaded } = useContext(AvatarContext);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    setLoaded(false);
  }, [src, setLoaded]);
  if (!src || failed) return null;
  return (
    <img
      data-slot="avatar-image"
      src={src}
      alt={alt}
      onLoad={() => setLoaded(true)}
      onError={() => {
        setFailed(true);
        setLoaded(false);
      }}
      className={clsx('aspect-square h-full w-full object-cover', className)}
      {...props}
    />
  );
}

export function AvatarFallback({ className, ...props }) {
  const { loaded } = useContext(AvatarContext);
  if (loaded) return null;
  return (
    <span
      data-slot="avatar-fallback"
      className={clsx(
        'flex h-full w-full items-center justify-center rounded-full bg-muted font-semibold text-foreground',
        className,
      )}
      {...props}
    />
  );
}

export function Alert({ variant = 'default', className, ...props }) {
  return (
    <div
      data-slot="alert"
      data-variant={variant}
      className={clsx(
        'w-full border px-4 py-3 text-sm',
        variant === 'destructive'
          ? 'border-destructive text-destructive bg-card'
          : 'border-border bg-card text-foreground',
        className,
      )}
      {...props}
    />
  );
}

export function AlertDescription({ className, ...props }) {
  return <div data-slot="alert-description" className={clsx('leading-relaxed', className)} {...props} />;
}

export function Card({ className, ...props }) {
  return (
    <div
      data-slot="card"
      className={clsx(
        'flex flex-col gap-5 border border-border bg-card p-6 text-card-foreground',
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }) {
  return <div data-slot="card-header" className={clsx('flex flex-col gap-1.5', className)} {...props} />;
}

export function CardTitle({ className, ...props }) {
  return <div data-slot="card-title" className={clsx('font-bold leading-tight', className)} {...props} />;
}

export function CardContent({ className, ...props }) {
  return <div data-slot="card-content" className={clsx(className)} {...props} />;
}

const CollapsibleContext = createContext({ open: false, onOpenChange: () => {} });

export function Collapsible({ open, onOpenChange, className, children, ...props }) {
  return (
    <CollapsibleContext.Provider value={{ open: Boolean(open), onOpenChange }}>
      <div
        data-slot="collapsible"
        data-state={open ? 'open' : 'closed'}
        className={className}
        {...props}
      >
        {children}
      </div>
    </CollapsibleContext.Provider>
  );
}

export function CollapsibleTrigger({ asChild = false, onClick, ...props }) {
  const { open, onOpenChange } = useContext(CollapsibleContext);
  const Comp = asChild ? Slot : 'button';
  return (
    <Comp
      data-slot="collapsible-trigger"
      aria-expanded={open}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) onOpenChange?.(!open);
      }}
      {...props}
    />
  );
}

export function CollapsibleContent({ className, children, ...props }) {
  const { open } = useContext(CollapsibleContext);
  return (
    <div
      data-slot="collapsible-content"
      data-state={open ? 'open' : 'closed'}
      hidden={!open}
      className={className}
      {...props}
    >
      {children}
    </div>
  );
}

const DialogContext = createContext({ onOpenChange: () => {} });

export function Dialog({ open, onOpenChange, children }) {
  if (!open) return null;
  return (
    <DialogContext.Provider value={{ onOpenChange }}>
      {children}
    </DialogContext.Provider>
  );
}

export function DialogContent({ className, onCloseAutoFocus, children, ...props }) {
  const { onOpenChange } = useContext(DialogContext);
  const ref = useRef(null);
  const restoreRef = useRef(onCloseAutoFocus);
  restoreRef.current = onCloseAutoFocus;

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    if (!el.open && typeof el.showModal === 'function') {
      el.showModal();
    }
    return () => {
      if (el.open) el.close();
      restoreRef.current?.({ preventDefault() {} });
    };
  }, []);

  return (
    <dialog
      ref={ref}
      data-slot="dialog-content"
      onCancel={(event) => {
        event.preventDefault();
        onOpenChange?.(false);
      }}
      onClick={(event) => {
        if (event.target === ref.current) onOpenChange?.(false);
      }}
      className={clsx(
        'm-auto w-[min(100%-2rem,28rem)] border border-border bg-card p-6 text-card-foreground backdrop:bg-black/50',
        className,
      )}
      {...props}
    >
      <div className="flex flex-col gap-4">{children}</div>
    </dialog>
  );
}

export function DialogHeader({ className, ...props }) {
  return <div data-slot="dialog-header" className={clsx('flex flex-col gap-1.5', className)} {...props} />;
}

export function DialogTitle({ className, ...props }) {
  return <h2 data-slot="dialog-title" className={clsx('text-xl font-bold leading-snug', className)} {...props} />;
}

export function DialogDescription({ className, ...props }) {
  return <p data-slot="dialog-description" className={clsx('text-sm text-muted-foreground', className)} {...props} />;
}

export function DialogFooter({ className, ...props }) {
  return <div data-slot="dialog-footer" className={clsx('flex justify-end gap-2 pt-1', className)} {...props} />;
}

export function DialogClose({ asChild = false, onClick, ...props }) {
  const { onOpenChange } = useContext(DialogContext);
  const Comp = asChild ? Slot : 'button';
  return (
    <Comp
      data-slot="dialog-close"
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) onOpenChange?.(false);
      }}
      {...props}
    />
  );
}
