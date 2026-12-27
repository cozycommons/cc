import { useCallback, useEffect, useRef, useState } from "react";
import { TABLE_JOIN_PATH } from "../../../src/contracts/limits.ts";
import type { AvatarId, TableDetail, TableSummary } from "../../../src/contracts/table.ts";
import type { BiteItem } from "../../../src/contracts/watch.ts";
import type { ShellProps } from "../shell";
import { tablesApi } from "../clients/tables";
import { dishFor, feedPool, proposeDishes } from "./bites";
import { lockBites } from "./client";
import { openPool } from "./openBites";
import type { SeatChoice } from "./SeatForm";
import { loadSolo, saveSolo, soloDay, type SoloDay } from "./solo";

const POLL_MS = 20_000;
const tableKey = (userId: string | null) => `sprout:${userId}:table`;
const nameKey = (userId: string | null) => `sprout:${userId}:table-name`;
const message = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong. Try again.");
const lostSeat = (error: unknown) => error instanceof Error && "status" in error && error.status === 403;

interface TableOptions extends Pick<ShellProps, "lane" | "userId" | "prefs"> {
  companion: AvatarId;
  bites: BiteItem[];
  /** Bites can be offered. Until `settled` they may be starter bites, which are not saved before one is played. */
  ready: boolean;
  settled: boolean;
  prefer: readonly string[];
}

export interface Playing {
  tableId: string;
  slot: number;
  day: string;
  bite: BiteItem;
  substituted: boolean;
}

export function useTable({ lane, userId, prefs, companion, bites, ready, settled, prefer }: TableOptions) {
  const [tables, setTables] = useState<TableSummary[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [table, setTable] = useState<TableDetail | null>(null);
  const [solo, setSolo] = useState<SoloDay | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const locked = useRef("");
  const provisional = useRef(false);
  const pollError = useRef<string | null>(null);
  const kids = prefs.audience_preset === "kids";

  const listTables = useCallback(async () => {
    try {
      const list = (await tablesApi.list()).tables ?? [];
      setTables(list);
      const saved = window.localStorage.getItem(tableKey(userId));
      setActiveId((current) => current ?? list.find((entry) => entry.id === saved)?.id ?? list[0]?.id ?? null);
    } catch (error) {
      setTables([]);
      setProblem(message(error));
    }
  }, [userId]);

  const leaveSeat = useCallback(async () => {
    window.localStorage.removeItem(tableKey(userId));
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
  const dinerFor = (day: string, seed: string) => ({ feed: feedPool(bites), open: openPool, lane, kids, day, seed, prefer });

  const dishesFor = (detail: TableDetail) => proposeDishes(dinerFor(detail.day, `${detail.id} ${detail.day}`));
  const unlocked = family && family.bites.length < 3 ? family : null;

  function lock(detail: TableDetail) {
    const key = `${detail.id} ${detail.day}`;
    if (locked.current === key) return;
    locked.current = key;
    lockBites(detail.id, detail.day, dishesFor(detail)).then(setTable, (error) => {
      locked.current = "";
      setProblem(message(error));
    });
  }

  useEffect(() => {
    if (unlocked && settled) lock(unlocked);
  });

  useEffect(() => {
    if (!alone || !ready) return;
    if (solo?.lane === lane && solo.day === today && !(settled && provisional.current)) return;
    const saved = loadSolo(userId, lane, today);
    const next = saved ?? { lane, day: today, bites: proposeDishes(dinerFor(today, `${userId} ${today}`)), done: {} };
    provisional.current = !saved && !settled;
    if (!saved && settled) saveSolo(userId, next);
    setSolo(next);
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

  function show(detail: TableDetail) {
    setTable(detail);
    setActiveId(detail.id);
    setProblem(null);
    window.localStorage.setItem(tableKey(userId), detail.id);
    void listTables();
  }

  async function seat(choice: SeatChoice, send: () => Promise<TableDetail>): Promise<TableDetail | null> {
    setProblem(null);
    window.localStorage.setItem(nameKey(userId), choice.displayName);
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
    seatName: window.localStorage.getItem(nameKey(userId)) ?? "",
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
      window.localStorage.setItem(tableKey(userId), tableId);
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
    open(slot: number, substitute = false): Playing | null {
      const dish = current?.bites.find((entry) => entry.slot === slot);
      if (!dish || !current) return null;
      const found = dishFor(substitute ? { ...dish, biteId: "unavailable" } : dish, dinerFor(current.day, current.id));
      return { tableId: current.id, slot, day: current.day, ...found };
    },
    /** Playing a bite makes the day's bites final, even if better ones arrive later. */
    keep() {
      if (unlocked) lock(unlocked);
      if (family || !solo || !provisional.current) return;
      provisional.current = false;
      saveSolo(userId, solo);
    },
    async finish(slot: number, day: string, score: number | null) {
      if (!family) {
        if (!solo) return;
        const next = { ...solo, done: { [slot]: score, ...solo.done } };
        saveSolo(userId, next);
        setSolo(next);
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
