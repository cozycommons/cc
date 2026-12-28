import { useCallback, useEffect, useRef, useState } from "react";
import { TABLE_JOIN_PATH } from "../../../src/contracts/limits.ts";
import type { AvatarId, RecentBite, TableBiteSlot, TableDetail, TableSummary } from "../../../src/contracts/table.ts";
import type { BiteItem } from "../../../src/contracts/watch.ts";
import type { ShellProps } from "../shell";
import { tablesApi } from "../clients/tables";
import { learnerStorage } from "../learnerStorage";
import { dishFor, feedPool, proposeDishes } from "./bites";
import { lockBites } from "./client";
import { openPool } from "./openBites";
import type { SeatChoice } from "./SeatForm";
import { loadSolo, lockSolo, saveSolo, soloDay, withLocked, type SoloDay } from "./solo";

const POLL_MS = 20_000;
const tableKey = (userId: string | null) => `sprout:${userId}:table`;
const nameKey = (userId: string | null) => `sprout:${userId}:table-name`;
const message = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong. Try again.");
const lostSeat = (error: unknown) => error instanceof Error && "status" in error && error.status === 403;

interface TableOptions extends Pick<ShellProps, "lane" | "userId" | "prefs"> {
  companion: AvatarId;
  bites: BiteItem[];
  /** Bites can be offered. Unless `settled` they may be starter bites, which are not saved before one is played. */
  ready: boolean;
  settled: boolean;
  prefer: readonly string[];
  /** Patterns the starting check says the learner knows. */
  known?: readonly string[];
  /** Words from the stories the learner has finished. */
  met?: readonly string[];
  recent: readonly RecentBite[];
  /** New words are waiting, so the learner's own table brings back bites they have played. */
  oldFirst?: boolean;
}

export interface Playing {
  tableId: string;
  slot: number;
  day: string;
  bite: BiteItem;
  substituted: boolean;
}

export function useTable({ lane, userId, prefs, companion, bites, ready, settled, prefer, known, met, recent, oldFirst = false }: TableOptions) {
  const [tables, setTables] = useState<TableSummary[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [table, setTable] = useState<TableDetail | null>(null);
  const [solo, setSolo] = useState<SoloDay | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const locking = useRef<{ key: string; winner: Promise<TableDetail> } | null>(null);
  const [provisional, setProvisional] = useState<BiteItem[] | null>(null);
  const soloLock = useRef<{ key: string; winner: Promise<TableBiteSlot[]> | null } | null>(null);
  const pollError = useRef<string | null>(null);
  const kids = prefs.audience_preset === "kids";

  const listTables = useCallback(async () => {
    try {
      const list = (await tablesApi.list()).tables ?? [];
      setTables(list);
      const saved = learnerStorage.getItem(tableKey(userId));
      setActiveId((current) => current ?? list.find((entry) => entry.id === saved)?.id ?? list[0]?.id ?? null);
    } catch (error) {
      setTables([]);
      setProblem(message(error));
    }
  }, [userId]);

  const leaveSeat = useCallback(async () => {
    learnerStorage.removeItem(tableKey(userId));
    setTable(null);
    setActiveId(null);
    await listTables();
  }, [userId, listTables]);

  useEffect(() => {
    void listTables();
  }, [listTables]);

  useEffect(() => {
    if (!activeId) return;
    let active = true;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      tablesApi.get(activeId).then(
        (detail) => {
          if (!active) return;
          setTable(detail);
          setProblem((shown) => (shown === pollError.current ? null : shown));
        },
        (error) => {
          if (!active) return;
          pollError.current = message(error);
          setProblem(pollError.current);
          if (lostSeat(error)) void leaveSeat();
        },
      );
    };
    refresh();
    const timer = window.setInterval(refresh, POLL_MS);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [activeId, leaveSeat]);

  const family = table && table.id === activeId ? table : null;
  const alone = tables !== null && activeId === null;
  const today = soloDay();
  const seen = new Map(recent.map((bite) => [bite.id, bite.day]));
  const dinerFor = (day: string, seed: string) => ({ feed: feedPool(bites), open: openPool, lane, kids, day, seed, prefer, seen });

  const dishesFor = (detail: TableDetail) => proposeDishes(dinerFor(detail.day, `${detail.id} ${detail.day}`));
  const unlocked = family && family.bites.length === 0 ? family : null;

  /** Resolves with the family's bites, which are someone else's when they locked theirs first. */
  function lock(detail: TableDetail): Promise<TableDetail> {
    const key = `${detail.id} ${detail.day}`;
    if (locking.current?.key === key) return locking.current.winner;
    const winner = lockBites(detail.id, detail.day, dishesFor(detail));
    locking.current = { key, winner };
    winner.then(setTable, () => {
      if (locking.current?.winner === winner) locking.current = null;
      setProblem("Your family's bites could not be opened. Try again.");
    });
    return winner;
  }

  useEffect(() => {
    if (unlocked && settled) void lock(unlocked).catch(() => undefined);
  });

  useEffect(() => {
    if (!alone || !ready) return;
    if (solo?.lane === lane && solo.day === today && !(provisional && (settled || provisional !== bites))) return;
    const saved = loadSolo(userId, lane, today);
    const next = saved ?? { lane, day: today, bites: proposeDishes({ ...dinerFor(today, `${userId} ${today}`), known, met, oldFirst }), done: {}, locked: false };
    setProvisional(saved || settled ? null : bites);
    setSolo(next);
  });

  useEffect(() => {
    if (solo && !provisional) saveSolo(userId, solo);
  }, [solo, provisional, userId]);

  /** Without an answer the learner still plays, with this device's own bites. The next bite asks again. */
  async function settleSolo(mine: SoloDay): Promise<TableBiteSlot[]> {
    if (mine.locked) return mine.bites;
    const key = `${mine.lane} ${mine.day}`;
    const lock = soloLock.current?.key === key && soloLock.current.winner ? soloLock.current : { key, winner: lockSolo(mine) };
    soloLock.current = lock;
    try {
      const bites = await lock.winner!;
      setSolo((shown) => (shown?.lane === mine.lane && shown.day === mine.day && !shown.locked ? withLocked(shown, bites) : shown));
      return bites;
    } catch {
      lock.winner = null;
      return mine.bites;
    }
  }

  useEffect(() => {
    if (!alone || !settled || !solo || solo.locked || provisional) return;
    if (soloLock.current?.key !== `${solo.lane} ${solo.day}`) void settleSolo(solo);
  });

  const mine = userId ?? "me";
  const own: TableDetail | null =
    alone && solo?.lane === lane
      ? {
          id: `solo ${lane}`,
          name: "Sprout",
          tz: "UTC",
          createdBy: mine,
          createdAt: solo.day,
          day: solo.day,
          members: [{ userId: mine, seat: 1, displayName: "I", avatarId: companion, joinedAt: solo.day }],
          bites: solo.bites,
          completions: Object.entries(solo.done).map(([slot, score]) => ({
            slot: Number(slot),
            userId: mine,
            score,
            completedAt: solo.day,
          })),
        }
      : null;
  const current = unlocked && ready && !settled ? { ...unlocked, bites: dishesFor(unlocked) } : (family ?? own);

  function serve(detail: TableDetail | null, slot: number, substitute = false): Playing | null {
    const dish = detail?.bites.find((entry) => entry.slot === slot);
    if (!dish || !detail) return null;
    const found = dishFor(substitute ? { ...dish, biteId: "unavailable" } : dish, dinerFor(detail.day, detail.id));
    return { tableId: detail.id, slot, day: detail.day, ...found };
  }
  const serveLatest = useRef(serve);
  serveLatest.current = serve;

  function show(detail: TableDetail) {
    setTable(detail);
    setActiveId(detail.id);
    setProblem(null);
    learnerStorage.setItem(tableKey(userId), detail.id);
    void listTables();
  }

  async function seat(choice: SeatChoice, send: () => Promise<TableDetail>): Promise<TableDetail | null> {
    setProblem(null);
    learnerStorage.setItem(nameKey(userId), choice.displayName);
    try {
      const detail = await send();
      show(detail);
      return detail;
    } catch (error) {
      setProblem(message(error));
      return null;
    }
  }

  async function invite(tableId: string) {
    setLink(null);
    setProblem(null);
    try {
      const { token } = await tablesApi.invite(tableId);
      setLink(`${window.location.origin}${TABLE_JOIN_PATH}${token}`);
    } catch (error) {
      setProblem(message(error));
    }
  }

  return {
    tables: tables ?? [],
    family,
    current,
    link,
    problem,
    seatName: learnerStorage.getItem(nameKey(userId)) ?? "",
    clearLink: () => setLink(null),
    clearProblem: () => setProblem(null),
    invite,
    join: (token: string, choice: SeatChoice) =>
      seat(choice, () => tablesApi.join({ token, displayName: choice.displayName, avatarId: choice.avatarId })),
    create: (choice: SeatChoice) =>
      seat(choice, () =>
        tablesApi.create({
          name: choice.tableName,
          tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
          displayName: choice.displayName,
          avatarId: choice.avatarId,
        }),
      ),
    choose(tableId: string) {
      setActiveId(tableId);
      setLink(null);
      setProblem(null);
      learnerStorage.setItem(tableKey(userId), tableId);
    },
    async leave() {
      if (!family) return;
      try {
        await tablesApi.leave(family.id);
      } catch (error) {
        if (!lostSeat(error)) return setProblem(message(error));
      }
      setProblem(null);
      await leaveSeat();
    },
    open: (slot: number, substitute = false) => serve(current, slot, substitute),
    /** Makes the day's bites final before one plays, so what is played and what is recorded always match. */
    async start(slot: number): Promise<Playing | null> {
      if (unlocked) {
        const winner = await lock(unlocked).catch(() => null);
        return serveLatest.current(winner, slot);
      }
      if (!family && solo && own) {
        setProvisional(null);
        return serveLatest.current({ ...own, bites: await settleSolo(solo) }, slot);
      }
      return serve(current, slot);
    },
    async finish(slot: number, day: string, score: number | null) {
      if (!family) {
        if (!solo) return;
        setSolo((shown) => shown && { ...shown, done: { [slot]: score, ...shown.done } });
        setProblem(null);
        return;
      }
      try {
        setTable(await tablesApi.complete(family.id, { day, slot, score }));
        setProblem(null);
      } catch (error) {
        setProblem(message(error));
        tablesApi.get(family.id).then(setTable, () => undefined);
      }
    },
  };
}

export type TableControls = ReturnType<typeof useTable>;
