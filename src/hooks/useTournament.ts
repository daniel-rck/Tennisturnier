import { type SetStateAction, useCallback, useEffect, useReducer, useRef, useState } from "react";
import { assignGroups } from "../groupScheduler";
import {
  defaultTournament,
  loadTournament,
  migrateFromLocalStorage,
  saveTournament,
} from "../storage";
import { syncStructures } from "../structure";
import type {
  BellVariant,
  Entry,
  EntryFormat,
  Format,
  Gender,
  Mode,
  Player,
  RevealCategory,
  RevealStep,
  Round,
  SyncConfig,
  Tournament,
} from "../types";
import { at } from "../utils/at.ts";

const newId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);

const UNDO_LIMIT = 10;

const reduceTournament = (prev: Tournament, action: SetStateAction<Tournament>): Tournament =>
  syncStructures(typeof action === "function" ? action(prev) : action);

export function useTournament() {
  // idb is async, so we start from defaults and hydrate in an effect. `hydrated`
  // gates persistence (so the initial default never clobbers stored data) and
  // lets the UI hold a loading state until the real tournament is read.
  // Every update runs through syncStructures (a pure reducer), so group
  // schedule and bracket always match the entries/settings — independent of
  // which panel is mounted.
  const [tournament, setTournament] = useReducer(reduceTournament, undefined, defaultTournament);
  const [hydrated, setHydrated] = useState(false);
  const hydratedRef = useRef(false);
  const undoStackRef = useRef<Tournament[]>([]);
  const [undoDepth, setUndoDepth] = useState(0);

  // Hydrate from idb on mount: migrate any legacy localStorage payload first,
  // then load the current tournament.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      await migrateFromLocalStorage();
      const loaded = await loadTournament();
      if (cancelled) return;
      setTournament(loaded);
      hydratedRef.current = true;
      setHydrated(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounce idb writes by ~250ms to avoid serializing the whole tournament on
  // every keystroke when typing player names. Never writes before hydration.
  useEffect(() => {
    if (!hydratedRef.current) return;
    const id = window.setTimeout(() => {
      void saveTournament(tournament);
    }, 250);
    return () => window.clearTimeout(id);
  }, [tournament]);

  /** Save current state onto the undo stack. Call before destructive actions. */
  // Last committed state, read by snapshot() outside of a state updater (an
  // updater with side effects runs twice under StrictMode).
  const committedRef = useRef(tournament);
  useEffect(() => {
    committedRef.current = tournament;
  }, [tournament]);

  const snapshot = useCallback(() => {
    undoStackRef.current = [...undoStackRef.current.slice(-(UNDO_LIMIT - 1)), committedRef.current];
    setUndoDepth(undoStackRef.current.length);
  }, []);

  const undo = useCallback(() => {
    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    const prev = at(stack, stack.length - 1);
    undoStackRef.current = stack.slice(0, -1);
    setUndoDepth(undoStackRef.current.length);
    // The live session is not part of the undo history: one that was started
    // after the snapshot stays connected.
    setTournament((cur) => ({ ...prev, sync: cur.sync ?? prev.sync }));
  }, []);

  // ---- Rotation: players ---------------------------------------------------

  const setSchedule = useCallback(
    (schedule: Round[]) => setTournament((prev) => ({ ...prev, schedule })),
    [],
  );

  const addPlayer = useCallback((name: string, gender: Gender) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setTournament((prev) => ({
      ...prev,
      players: [...prev.players, { id: newId(), name: trimmed, gender }],
      schedule: [],
    }));
  }, []);

  const updatePlayer = useCallback(
    (id: string, patch: Partial<Pick<Player, "name" | "gender">>) =>
      setTournament((prev) => ({
        ...prev,
        players: prev.players.map((p) =>
          // Names are stored as typed (trimmed on blur) so a space between
          // first and last name survives the keystroke.
          p.id === id ? { ...p, ...patch } : p,
        ),
        // A gender change can invalidate a mixed schedule's pairings.
        schedule:
          patch.gender !== undefined &&
          prev.mode === "mixed" &&
          prev.players.some((p) => p.id === id && p.gender !== patch.gender)
            ? []
            : prev.schedule,
      })),
    [],
  );

  const removePlayer = useCallback(
    (id: string) =>
      setTournament((prev) => ({
        ...prev,
        players: prev.players.filter((p) => p.id !== id),
        schedule: [],
      })),
    [],
  );

  const setPlayersOrder = useCallback(
    (players: Player[]) => setTournament((prev) => ({ ...prev, players })),
    [],
  );

  const sortPlayersBy = useCallback(
    (criterion: "name" | "women-first" | "men-first") =>
      setTournament((prev) => {
        const next = prev.players.slice();
        if (criterion === "name") {
          next.sort((a, b) => a.name.localeCompare(b.name, "de"));
        } else {
          const firstGender: Gender = criterion === "women-first" ? "F" : "M";
          next.sort((a, b) => {
            if (a.gender === b.gender) return a.name.localeCompare(b.name, "de");
            return a.gender === firstGender ? -1 : 1;
          });
        }
        return { ...prev, players: next };
      }),
    [],
  );

  // ---- Top-level settings --------------------------------------------------

  const setFormat = useCallback(
    (format: Format) =>
      setTournament((prev) => ({
        ...prev,
        format,
        schedule: [],
        groupSchedule: [],
        bracket: [],
      })),
    [],
  );

  const setEntryFormat = useCallback(
    (entryFormat: EntryFormat) =>
      setTournament((prev) => ({
        ...prev,
        entryFormat,
        entries: prev.entries.map((e) => ({
          ...e,
          members:
            entryFormat === "singles"
              ? e.members.slice(0, 1)
              : e.members.length === 1
                ? [...e.members, ""]
                : e.members,
        })),
        groupSchedule: [],
        bracket: [],
      })),
    [],
  );

  const setMode = useCallback(
    (mode: Mode) => setTournament((prev) => ({ ...prev, mode, schedule: [] })),
    [],
  );

  const setCourts = useCallback(
    (courts: number) =>
      setTournament((prev) => ({
        ...prev,
        courts: Math.max(1, Math.min(20, Math.round(courts))),
      })),
    [],
  );

  const setRounds = useCallback(
    (rounds: number) =>
      setTournament((prev) => ({
        ...prev,
        rounds: Math.max(1, Math.min(50, Math.round(rounds))),
        schedule: [],
      })),
    [],
  );

  const setAllowPartialFinalRound = useCallback(
    (allowPartialFinalRound: boolean) =>
      setTournament((prev) => ({
        ...prev,
        allowPartialFinalRound,
        schedule: [],
      })),
    [],
  );

  const setGroupCount = useCallback(
    (groupCount: number) =>
      setTournament((prev) => {
        const next = Math.max(1, Math.min(8, Math.round(groupCount)));
        if (next === prev.groupCount) return prev;
        // Group count changed — re-shuffle (anything else would be inconsistent).
        const { groups } = assignGroups(prev.entries, next);
        return {
          ...prev,
          groupCount: next,
          groupAssignment: groups.map((g) => g.map((e) => e.id)),
          groupSchedule: [],
          bracket: [],
        };
      }),
    [],
  );

  const setAdvancePerGroup = useCallback(
    (advancePerGroup: number) =>
      setTournament((prev) => ({
        ...prev,
        advancePerGroup: Math.max(1, Math.min(4, Math.round(advancePerGroup))),
        bracket: [],
      })),
    [],
  );

  const setName = useCallback((name: string) => setTournament((prev) => ({ ...prev, name })), []);

  const setTimerMinutes = useCallback(
    (timerMinutes: number) =>
      setTournament((prev) => ({
        ...prev,
        timerMinutes: Math.max(1, Math.min(120, Math.round(timerMinutes))),
      })),
    [],
  );

  const setBellVariant = useCallback(
    (bellVariant: BellVariant) => setTournament((prev) => ({ ...prev, bellVariant })),
    [],
  );

  // ---- Entries (groups/KO) -------------------------------------------------

  const addEntry = useCallback((members: string[]) => {
    const cleaned = members.map((m) => m.trim()).filter((m) => m.length > 0);
    if (cleaned.length === 0) return;
    setTournament((prev) => {
      const filled =
        prev.entryFormat === "doubles" && cleaned.length === 1 ? [...cleaned, ""] : cleaned;
      const id = newId();
      const newEntry: Entry = {
        id,
        name: deriveEntryName(filled),
        members: filled,
      };
      // If groups are already assigned, drop the new entry into the smallest group
      // to keep balance — instead of throwing away all existing scores.
      let nextAssignment = prev.groupAssignment;
      if (nextAssignment.length > 0) {
        const smallest = nextAssignment.reduce(
          (acc, g, i) => (g.length < at(nextAssignment, acc).length ? i : acc),
          0,
        );
        nextAssignment = nextAssignment.map((g, i) => (i === smallest ? [...g, id] : g));
      }
      return {
        ...prev,
        entries: [...prev.entries, newEntry],
        groupAssignment: nextAssignment,
        bracket: [],
      };
    });
  }, []);

  const updateEntry = useCallback(
    (id: string, patch: Partial<Pick<Entry, "name" | "members">>) =>
      setTournament((prev) => ({
        ...prev,
        entries: prev.entries.map((e) => {
          if (e.id !== id) return e;
          // Members are stored as typed (trimmed on blur); deriveEntryName trims.
          const members = patch.members ?? e.members;
          const explicitName = patch.name?.trim();
          const autoName = deriveEntryName(members);
          // If user typed a name, keep it; if user cleared name, regenerate auto.
          const name =
            explicitName !== undefined && explicitName !== ""
              ? explicitName
              : explicitName === ""
                ? autoName
                : isAutoName(e.name, e.members)
                  ? autoName
                  : e.name;
          return { ...e, members, name };
        }),
      })),
    [],
  );

  const removeEntry = useCallback(
    (id: string) =>
      setTournament((prev) => ({
        ...prev,
        entries: prev.entries.filter((e) => e.id !== id),
        // Strip the entry from the group assignment — keep other groups intact.
        groupAssignment: prev.groupAssignment.map((g) => g.filter((eid) => eid !== id)),
        // Drop matches involving this entry, keep the rest.
        groupSchedule: prev.groupSchedule.filter((m) => m.entryA !== id && m.entryB !== id),
        // Bracket is rebuilt structurally on next render, but score for matches
        // referencing a removed entry would mislead — clear it.
        bracket: [],
      })),
    [],
  );

  /** Reorder for display only — group assignment & schedules stay intact. */
  const setEntriesOrder = useCallback(
    (entries: Entry[]) => setTournament((prev) => ({ ...prev, entries })),
    [],
  );

  const sortEntriesByName = useCallback(
    () =>
      setTournament((prev) => ({
        ...prev,
        entries: prev.entries.slice().sort((a, b) => a.name.localeCompare(b.name, "de")),
      })),
    [],
  );

  /** Re-shuffle group assignment using snake allocation; clears scores. */
  const reshuffleGroups = useCallback(
    () =>
      setTournament((prev) => {
        const { groups } = assignGroups(prev.entries, prev.groupCount);
        return {
          ...prev,
          groupAssignment: groups.map((g) => g.map((e) => e.id)),
          groupSchedule: [],
          bracket: [],
        };
      }),
    [],
  );

  // ---- Schedules / scores --------------------------------------------------

  const setMatchScore = useCallback(
    (roundIndex: number, court: number, scoreA: number | undefined, scoreB: number | undefined) =>
      setTournament((prev) => ({
        ...prev,
        schedule: prev.schedule.map((r) =>
          r.index !== roundIndex
            ? r
            : {
                ...r,
                matches: r.matches.map((m) => (m.court !== court ? m : { ...m, scoreA, scoreB })),
              },
        ),
      })),
    [],
  );

  const setGroupScore = useCallback(
    (group: number, matchIndex: number, scoreA: number | undefined, scoreB: number | undefined) =>
      setTournament((prev) => ({
        ...prev,
        groupSchedule: prev.groupSchedule.map((m) =>
          m.group === group && m.matchIndex === matchIndex ? { ...m, scoreA, scoreB } : m,
        ),
      })),
    [],
  );

  const setBracketScore = useCallback(
    (matchId: string, scoreA: number | undefined, scoreB: number | undefined) =>
      setTournament((prev) => ({
        ...prev,
        bracket: prev.bracket.map((m) => (m.matchId === matchId ? { ...m, scoreA, scoreB } : m)),
      })),
    [],
  );

  const reset = useCallback(() => setTournament(defaultTournament()), []);

  const setThirdPlaceMatch = useCallback(
    (thirdPlaceMatch: boolean) =>
      setTournament((prev) => ({
        ...prev,
        thirdPlaceMatch,
        // Bracket structure changes -> rebuild
        bracket: [],
      })),
    [],
  );

  const setPerGenderRanking = useCallback(
    (perGenderRanking: boolean) => setTournament((prev) => ({ ...prev, perGenderRanking })),
    [],
  );

  const setRevealActive = useCallback(
    (active: boolean) =>
      setTournament((prev) => ({
        ...prev,
        reveal: { ...prev.reveal, active },
      })),
    [],
  );

  const setRevealStep = useCallback(
    (category: RevealCategory, step: RevealStep) =>
      setTournament((prev) => ({
        ...prev,
        reveal: {
          ...prev.reveal,
          steps: { ...prev.reveal.steps, [category]: step },
        },
      })),
    [],
  );

  const resetReveal = useCallback(
    () =>
      setTournament((prev) => ({
        ...prev,
        reveal: {
          ...prev.reveal,
          steps: { overall: 0, women: 0, men: 0 },
        },
      })),
    [],
  );

  const setSync = useCallback((sync: SyncConfig | undefined) => {
    const ended = committedRef.current.sync?.shareCode;
    if (!sync && ended) {
      // The share code is invalid from now on, so undo must not bring it back.
      undoStackRef.current = undoStackRef.current.map((t) =>
        t.sync?.shareCode === ended ? { ...t, sync: undefined } : t,
      );
    }
    setTournament((prev) => ({ ...prev, sync }));
  }, []);

  /** Replace the entire tournament, e.g. after import. */
  const replaceTournament = useCallback((next: Tournament) => setTournament(next), []);

  return {
    tournament,
    hydrated,
    snapshot,
    undo,
    canUndo: undoDepth > 0,
    setSchedule,
    addPlayer,
    updatePlayer,
    removePlayer,
    setPlayersOrder,
    sortPlayersBy,
    setFormat,
    setEntryFormat,
    setMode,
    setCourts,
    setRounds,
    setAllowPartialFinalRound,
    setGroupCount,
    setAdvancePerGroup,
    setName,
    setTimerMinutes,
    setBellVariant,
    addEntry,
    updateEntry,
    removeEntry,
    setEntriesOrder,
    sortEntriesByName,
    reshuffleGroups,
    setMatchScore,
    setGroupScore,
    setBracketScore,
    setThirdPlaceMatch,
    setPerGenderRanking,
    setRevealActive,
    setRevealStep,
    resetReveal,
    setSync,
    replaceTournament,
    reset,
  };
}

function deriveEntryName(members: string[]): string {
  const cleaned = members.map((m) => m.trim()).filter((m) => m.length > 0);
  return cleaned.join(" & ");
}

function isAutoName(name: string, members: string[]): boolean {
  return name === deriveEntryName(members);
}
