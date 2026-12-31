import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSync } from "../hooks/useSync";
import { useTournament } from "../hooks/useTournament";
import { defaultTournament } from "../storage";
import type { Tournament } from "../types";

const session = { shareCode: "ABCDEF", ownerToken: "secret", enabled: true };

const start = async () => {
  const { result } = renderHook(() => useTournament());
  await waitFor(() => expect(result.current.hydrated).toBe(true));
  return result;
};

const owner = (name: string): Tournament => ({ ...defaultTournament(), name, sync: session });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("undo during a live session", () => {
  it("keeps a session that was started after the snapshot", async () => {
    const t = await start();
    act(() => t.current.snapshot());
    act(() => t.current.setSync(session));
    act(() => t.current.undo());
    expect(t.current.tournament.sync).toEqual(session);
  });

  it("does not bring back a session that has ended", async () => {
    const t = await start();
    act(() => t.current.setSync(session));
    act(() => t.current.setName("Sommercup"));
    act(() => t.current.snapshot());
    act(() => t.current.setSync(undefined));
    act(() => t.current.reset());
    act(() => t.current.undo());
    expect(t.current.tournament.name).toBe("Sommercup");
    expect(t.current.tournament.sync).toBeUndefined();
  });
});

describe("useSync as owner", () => {
  it("stays the owner when opening the own share link", async () => {
    const applyRemote = vi.fn<(next: Tournament) => void>();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () =>
        json({ tournament: defaultTournament(), version: 1, updatedAt: "" }),
      ),
    );
    const { result } = renderHook(() =>
      useSync({ tournament: owner("Cup"), setSync: () => undefined, applyRemote }),
    );
    await act(() => result.current.joinSession("abcdef"));
    expect(applyRemote).not.toHaveBeenCalled();
  });

  it("pushes the last change again after a server error", async () => {
    vi.useFakeTimers();
    const names: string[] = [];
    let status = 500;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (_url, init) => {
        names.push(JSON.parse(String(init?.body)).tournament.name);
        return json({ version: 2 }, status);
      }),
    );
    const tournament = owner("Finale 6:4");
    const args = { tournament, setSync: () => undefined, applyRemote: () => undefined };
    const { result } = renderHook(() => useSync(args));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(result.current.status).toBe("error");
    status = 200;
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(result.current.status).toBe("live");
    expect(names).toEqual(["Finale 6:4", "Finale 6:4"]);
  });
});
