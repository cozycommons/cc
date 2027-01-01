import { useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { ChevronDown, Share2, UserPlus, X } from "lucide-react";
import { TABLE_SEATS } from "../../../src/contracts/limits.ts";
import type { AvatarId, TableDetail } from "../../../src/contracts/table.ts";
import { Avatar } from "../Avatar";
import { dishName, dishNames, receipt } from "../table/bites";
import { SeatForm } from "../table/SeatForm";
import { shareText } from "../table/share";
import type { TableControls } from "../table/useTable";
import { Surface } from "../theme/Surface";

interface FamilyStripProps {
  table: TableControls;
  userId: string | null;
  companion: AvatarId;
  onPlay: (slot: number) => void;
  onOpenOnboarding: () => void;
}

const donePips = (family: TableDetail, memberId: string) =>
  family.completions.filter((entry) => entry.userId === memberId).length;

export function FamilyStrip({ table, userId, companion, onPlay, onOpenOnboarding }: FamilyStripProps) {
  const { family, tables } = table;
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState<"closed" | "invite" | "create">("closed");
  const [status, setStatus] = useState("");
  const [leaving, setLeaving] = useState(false);
  const shared = family !== null && family.members.length > 1;
  const full = family !== null && family.members.length >= TABLE_SEATS;

  function invite() {
    setStatus("");
    if (!family) return setSheet("create");
    setSheet("invite");
    void table.invite(family.id);
  }

  const inviteButton = !full && (
    <Button className="jn-pill" aria-label="Invite" onClick={invite}>
      <UserPlus size={16} aria-hidden="true" /> <span>Invite</span>
    </Button>
  );
  const toggle = family && (
    <Button
      className="sf-icon-btn jn-toggle"
      aria-label={open ? "Hide family details" : "Show family details"}
      aria-expanded={open}
      onClick={() => {
        setOpen(!open);
        setLeaving(false);
      }}
    >
      <ChevronDown size={20} aria-hidden="true" />
    </Button>
  );

  return (
    <section className="jn-strip" data-shared={shared} aria-label="Family">
      {shared ? (
        <>
          <div className="jn-strip-head">
            <h2>{family.name}</h2>
            <Button
              className="sf-icon-btn"
              aria-label="Share receipt"
              title="Share receipt"
              onClick={() =>
                void shareText({ text: receipt(family, userId) }, "Receipt copied.", "Could not copy the receipt.").then(setStatus)
              }
            >
              <Share2 size={18} aria-hidden="true" />
            </Button>
            {inviteButton}
            {toggle}
          </div>
          <ul className="jn-members">
            {family.members.map((member) => {
              const finished = donePips(family, member.userId);
              return (
                <li key={member.userId}>
                  <Avatar id={member.avatarId} size={40} mood={finished >= 3 ? "cheer" : "idle"} />
                  <span>{member.userId === userId ? "You" : member.displayName}</span>
                  <span className="jn-pips" role="img" aria-label={`${finished} of 3 bites done`}>
                    {dishNames.map((name, index) => <i key={name} data-on={index < finished} />)}
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <div className="jn-solo">
          <strong>Study with family?</strong>
          <Button className="jn-text" onClick={onOpenOnboarding}>Check my level</Button>
          {inviteButton}
          {toggle}
        </div>
      )}
      {status && <p className="jn-status" role="status">{status}</p>}

      {family && open && (
        <div className="jn-drawer">
          {tables.length > 1 && (
            <SegmentedControl
              className="sf-seg"
              aria-label="Your families"
              value={family.id}
              onValueChange={(value) => {
                if (typeof value === "string") table.choose(value);
              }}
            >
              {tables.map((entry) => (
                <SegmentedControlItem key={entry.id} value={entry.id}>{entry.name}</SegmentedControlItem>
              ))}
            </SegmentedControl>
          )}
          <ol className="jn-family-bites" aria-label="Today's bites for everyone">
            {family.bites.map((bite) => {
              const finishers = family.members.filter((member) =>
                family.completions.some((entry) => entry.slot === bite.slot && entry.userId === member.userId),
              );
              return (
                <li key={bite.slot}>
                  <Button className="jn-family-bite" onClick={() => onPlay(bite.slot)}>
                    <strong>{dishName(bite.slot, table.open(bite.slot)?.bite)}</strong>
                    <span>{bite.title}</span>
                    <span className="jn-finishers" role="img" aria-label={`${finishers.length} finished`}>
                      {finishers.map((member) => <Avatar key={member.userId} id={member.avatarId} size={20} />)}
                    </span>
                  </Button>
                </li>
              );
            })}
          </ol>
          <ul className="jn-ticker" aria-label="Family activity today" aria-live="polite">
            {family.completions.length === 0 && <li>No one has started today.</li>}
            {[...family.completions].reverse().map((entry) => {
              const member = family.members.find((candidate) => candidate.userId === entry.userId);
              if (!member) return null;
              return (
                <li key={`${entry.slot} ${entry.userId}`}>
                  <Avatar id={member.avatarId} size={20} />
                  {member.userId === userId ? "You" : member.displayName} finished{" "}
                  {family.bites.find((bite) => bite.slot === entry.slot)?.title ?? "a bite"}
                </li>
              );
            })}
          </ul>
          <div className="jn-drawer-foot">
            {shared && <Button className="jn-text" onClick={onOpenOnboarding}>Check my level</Button>}
            <Button className="jn-text" onClick={() => setSheet("create")}>New family</Button>
            <Button
              className="jn-text"
              data-agent-confirm={leaving ? `Leave "${family.name}"?` : undefined}
              onClick={() => {
                if (!leaving) return setLeaving(true);
                setLeaving(false);
                void table.leave();
              }}
            >
              {leaving ? "Tap again to leave" : "Leave"}
            </Button>
          </div>
        </div>
      )}

      <Dialog
        open={sheet !== "closed"}
        onOpenChange={(next) => {
          if (next) return;
          setSheet("closed");
          setStatus("");
          table.clearLink();
        }}
      >
        <DialogBackdrop className="sf-scrim" />
        <DialogContent className="sf-sheet">
          <Surface name="paper" className="sf-sheet-body">
            <div className="sf-sheet-head">
              <DialogTitle>{sheet === "create" ? "Start a family" : "Invite family"}</DialogTitle>
              <DialogClose className="sf-icon-btn" aria-label="Close">
                <X size={20} aria-hidden="true" />
              </DialogClose>
            </div>
            <DialogDescription className="jn-sheet-lead">
              {sheet === "create"
                ? "Share three short bites a day with up to five people you love."
                : "Anyone with this link can join. It replaces any earlier one."}
            </DialogDescription>
            {table.problem && <p className="tb-problem" role="alert">{table.problem}</p>}
            {sheet === "create" ? (
              <SeatForm
                action="Create and invite"
                askTableName
                initialName={table.seatName}
                initialAvatar={companion}
                onSubmit={async (choice) => {
                  const created = await table.create(choice);
                  if (!created) return;
                  setSheet("invite");
                  await table.invite(created.id);
                }}
              />
            ) : table.link ? (
              <div className="jn-invite">
                <label>
                  Invite link
                  <input readOnly value={table.link} data-agent-secret onFocus={(event) => event.target.select()} />
                </label>
                <Button
                  className="sf-btn"
                  onClick={() =>
                    void shareText(
                      { text: `Learn with us on Sprout: ${family?.name ?? "our family"}`, url: table.link! },
                      "Link copied.",
                      "Select the link to copy it.",
                    ).then(setStatus)
                  }
                >
                  Share link
                </Button>
                {status && <p role="status">{status}</p>}
              </div>
            ) : (
              !table.problem && <p className="sf-loading" role="status">Making your link</p>
            )}
          </Surface>
        </DialogContent>
      </Dialog>
    </section>
  );
}
