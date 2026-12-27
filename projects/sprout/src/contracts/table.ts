import { z } from "zod";
import { BITES_PER_DAY, TABLE_SEATS } from "./limits.ts";
import { Lane, Slug } from "./watch.ts";

export const AvatarId = z.enum([
  "red-panda", "brown-bear", "formosan-bear", "calico-cat", "shiba", "panda", "frog", "bunny",
]);
export type AvatarId = z.infer<typeof AvatarId>;

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const TableName = z.string().trim().min(1).max(60);
const DisplayName = z.string().trim().min(1).max(40);
const TimeZone = z.string().min(1).max(64).refine(isTimeZone, "Unknown time zone");
export const TableDay = z.iso.date().describe("Calendar day in the table's time zone.");
const Slot = z.int().min(1).max(BITES_PER_DAY);

export const TableSummary = z.strictObject({
  id: z.uuid(),
  name: TableName,
  tz: TimeZone,
  joinedAt: z.iso.datetime(),
});
export type TableSummary = z.infer<typeof TableSummary>;

export const TableMember = z.strictObject({
  userId: z.uuid(),
  seat: z.int().min(1).max(TABLE_SEATS),
  displayName: DisplayName,
  avatarId: AvatarId,
  joinedAt: z.iso.datetime(),
});
export type TableMember = z.infer<typeof TableMember>;

export const TableBiteSlot = z.strictObject({ slot: Slot, biteId: Slug, title: z.string().min(1).max(120) });
export type TableBiteSlot = z.infer<typeof TableBiteSlot>;

export const TableCompletion = z.strictObject({
  slot: Slot,
  userId: z.uuid(),
  score: z.number().min(0).max(1).nullable().describe("Null for a bite with no score, such as a clip."),
  completedAt: z.iso.datetime(),
});
export type TableCompletion = z.infer<typeof TableCompletion>;

export const TableDetail = z
  .strictObject({
    id: z.uuid(),
    name: TableName,
    tz: TimeZone,
    createdBy: z.uuid(),
    createdAt: z.iso.datetime(),
    day: TableDay,
    members: z.array(TableMember).min(1).max(TABLE_SEATS),
    bites: z.array(TableBiteSlot).max(BITES_PER_DAY),
    completions: z.array(TableCompletion),
  })
  .superRefine((table, ctx) => {
    const unique = (path: string, keys: (string | number)[]) => {
      if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", path: [path], message: "Duplicate entry" });
    };
    unique("members", table.members.map((member) => member.seat));
    unique("members", table.members.map((member) => member.userId));
    unique("bites", table.bites.map((bite) => bite.slot));
    unique("completions", table.completions.map((done) => `${done.slot} ${done.userId}`));
  });
export type TableDetail = z.infer<typeof TableDetail>;

export const CreateTableInput = z.strictObject({
  name: TableName,
  tz: TimeZone,
  displayName: DisplayName,
  avatarId: AvatarId,
});
export type CreateTableInput = z.infer<typeof CreateTableInput>;

export const InviteToken = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/)
  .describe("<tableId>.<32 random bytes, base64url>. Store only a hash of the secret.");
export type InviteToken = z.infer<typeof InviteToken>;

export const TableInvite = z.strictObject({ tableId: z.uuid(), token: InviteToken });
export type TableInvite = z.infer<typeof TableInvite>;

export const JoinTableInput = z.strictObject({ token: InviteToken, displayName: DisplayName, avatarId: AvatarId });
export type JoinTableInput = z.infer<typeof JoinTableInput>;

export const CompleteBiteInput = z.strictObject({
  day: TableDay,
  slot: Slot,
  score: TableCompletion.shape.score,
});
export type CompleteBiteInput = z.infer<typeof CompleteBiteInput>;

export const BiteFeedback = z.enum(["again", "boring", "too_hard"]);
export type BiteFeedback = z.infer<typeof BiteFeedback>;

export const RecentBite = z.strictObject({ id: Slug, day: TableDay.describe("The last day it was played.") });
export type RecentBite = z.infer<typeof RecentBite>;

export const SeenBiteInput = z.strictObject({
  bite_id: Slug,
  lane: Lane,
  day: TableDay,
  feedback: BiteFeedback.optional(),
});
export type SeenBiteInput = z.infer<typeof SeenBiteInput>;
