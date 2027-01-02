export function Tiles<T extends string | number>({ label, items, value, onChange }: { label: string; items: { key: T; title: string; note?: string }[]; value?: T; onChange: (key: T) => void }) {
  return (
    <fieldset className="tiles">
      <legend>{label}</legend>
      {items.map(({ key, title, note }) => (
        <label key={key}>
          <input type="radio" name={label} checked={key === value} onChange={() => onChange(key)} />
          <span>{title}{note && <small>{note}</small>}</span>
        </label>
      ))}
    </fieldset>
  );
}
