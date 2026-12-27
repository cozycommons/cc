import { useState, type FormEvent } from "react";
import { Button } from "@ui-sdk/react/button";
import type { AvatarId } from "../../../src/contracts/table.ts";
import { AvatarPicker } from "../Avatar";

export interface SeatChoice {
  tableName: string;
  displayName: string;
  avatarId: AvatarId;
}

const DEFAULT_TABLE_NAME = "Our family";
const typed = (value: string, initial: string) => value.trim() !== "" && value !== initial;

interface SeatFormProps {
  action: string;
  askTableName: boolean;
  initialName: string;
  initialAvatar: AvatarId;
  onSubmit: (choice: SeatChoice) => Promise<void>;
}

export function SeatForm({ action, askTableName, initialName, initialAvatar, onSubmit }: SeatFormProps) {
  const [tableName, setTableName] = useState(DEFAULT_TABLE_NAME);
  const [displayName, setDisplayName] = useState(initialName);
  const [avatarId, setAvatarId] = useState(initialAvatar);
  const [busy, setBusy] = useState(false);

  const unsaved = busy || avatarId !== initialAvatar || typed(displayName, initialName) || typed(tableName, DEFAULT_TABLE_NAME);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!displayName.trim() || (askTableName && !tableName.trim())) return;
    setBusy(true);
    await onSubmit({ tableName: tableName.trim(), displayName: displayName.trim(), avatarId });
    setBusy(false);
  }

  return (
    <form className="tb-form" data-unsaved={unsaved} onSubmit={(event) => void submit(event)}>
      {askTableName && (
        <label>
          Family name
          <input value={tableName} maxLength={60} required onChange={(event) => setTableName(event.target.value)} />
        </label>
      )}
      <label>
        Your name
        <input value={displayName} maxLength={40} required onChange={(event) => setDisplayName(event.target.value)} />
      </label>
      <AvatarPicker legend="Pick your buddy" value={avatarId} onPick={setAvatarId} />
      <Button type="submit" className="sf-btn" disabled={busy}>
        {action}
      </Button>
    </form>
  );
}
