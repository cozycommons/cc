import { readEnd, type End } from "./protocol";

export interface Member {
  id: string;
  sid: string;
  user: string;
  guest: boolean;
  ready: boolean;
  /** When the held seat is given up. Null while a socket has it. */
  expiresAt: number | null;
  /** The last message taken from each sender. */
  acked: Record<string, number>;
}

export interface Entry { seq: number; data: string; /** Bytes this sender has relayed, up to and with this message. */ total: number }

/** What one member sent and somebody still has to acknowledge. It outlives the member, so a held seat misses nothing. */
export class Stream {
  sent = 0;
  total = 0;
  log: Entry[] = [];
  snapshots = new Map<string, string>();

  push(data: string) {
    this.sent += 1;
    this.total += data.length;
    this.log.push({ seq: this.sent, data, total: this.total });
  }

  after(seq: number) {
    const first = this.log[0]?.seq ?? this.sent + 1;
    return this.log.slice(Math.max(0, seq + 1 - first));
  }

  bytesAfter(seq: number) {
    const first = this.log[0];
    const next = first && this.log[Math.max(0, seq + 1 - first.seq)];
    return next ? this.total - next.total + next.data.length : 0;
  }

  /** Puts back one stored chunk, after the older ones. Messages missing in between are ones that everybody had. */
  restore(entries: Entry[]) {
    const last = entries[entries.length - 1];
    if (last.seq <= this.sent) return;
    this.log = entries[0].seq === this.sent + 1 ? this.log.concat(entries) : entries;
    this.sent = last.seq;
    this.total = last.total;
  }

  /** Forgets what everybody has. */
  trim(seq: number) {
    const first = this.log[0];
    if (first && seq >= first.seq) this.log.splice(0, seq + 1 - first.seq);
  }
}

interface Player { id: string; user: string; guest: boolean }

export class Room {
  members = new Map<string, Member>();
  streams = new Map<string, Stream>();
  match = 0;
  /** Who plays the current match. Empty unless the room is for two. */
  players: Player[] = [];
  ends = new Map<string, End>();
  decided = true;
  /** The id that the result of the current match will have. */
  result = "";

  constructor(readonly id: string, readonly invite: string, readonly capacity: number) {}

  stream(member: string) {
    let stream = this.streams.get(member);
    if (!stream) this.streams.set(member, stream = new Stream());
    return stream;
  }

  admit(member: Member) {
    // A new member starts from now: it is not owed what was said before.
    for (const [sender, { sent }] of this.streams) member.acked[sender] = sent;
    this.members.set(member.id, member);
    this.stream(member.id);
  }

  /** Each message from the others that this member has not acknowledged. */
  pending(member: Member) {
    let count = 0;
    let bytes = 0;
    for (const [sender, stream] of this.streams) {
      if (sender === member.id) continue;
      const acked = member.acked[sender] ?? 0;
      count += stream.sent - acked;
      bytes += stream.bytesAfter(acked);
    }
    return { count, bytes };
  }

  /** Drops what every recipient of this sender has. A sender that left goes too, once nobody waits for it. */
  trim(sender: string) {
    const stream = this.streams.get(sender);
    if (!stream) return;
    let least = stream.sent;
    for (const member of this.members.values()) if (member.id !== sender) least = Math.min(least, member.acked[sender] ?? 0);
    stream.trim(least);
    if (this.members.has(sender) || stream.log.length) return;
    this.streams.delete(sender);
    for (const member of this.members.values()) delete member.acked[sender];
  }

  remove(member: Member) {
    this.members.delete(member.id);
    this.streams.get(member.id)?.snapshots.clear();
    for (const sender of Array.from(this.streams.keys())) this.trim(sender);
  }

  /** After a restore. An `acked` is saved later than the stream, so it can be behind what the stream has forgotten. */
  settleStreams() {
    for (const id of this.members.keys()) this.stream(id);
    for (const [sender, { log, sent }] of Array.from(this.streams)) {
      const least = (log[0]?.seq ?? sent + 1) - 1;
      for (const member of this.members.values()) if (member.id !== sender) member.acked[sender] = Math.max(least, member.acked[sender] ?? 0);
      this.trim(sender);
    }
  }

  toRow() {
    const { id, invite, capacity, match, players, decided, result } = this;
    return { id, invite, capacity, match, players, decided, result, ends: Array.from(this.ends), members: Array.from(this.members.values()) };
  }

  static fromRow(row: ReturnType<Room["toRow"]>) {
    const room = new Room(row.id, row.invite, row.capacity);
    room.match = row.match;
    room.players = row.players;
    room.decided = row.decided;
    room.result = row.result;
    room.ends = new Map(row.ends.map(([id, end]) => [id, readEnd({ ...end })]));
    room.members = new Map(row.members.map((member) => [member.id, member]));
    return room;
  }
}
