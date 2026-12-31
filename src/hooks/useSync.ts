import { useCallback, useEffect, useRef, useState } from "react";
import { type TranslationKey, useTranslation } from "../i18n";
import type { SyncConfig, Tournament } from "../types";

export type SyncStatus = "disabled" | "connecting" | "live" | "offline" | "error";
export type SyncRole = "none" | "owner" | "viewer";

interface CreateResponse {
  code: string;
  ownerToken: string;
  version: number;
}

interface ReadResponse {
  tournament: Tournament;
  version: number;
  updatedAt: string;
}

interface UseSyncArgs {
  tournament: Tournament;
  setSync: (config: SyncConfig | undefined) => void;
  /** Replace the entire tournament (used when applying a remote snapshot). */
  applyRemote: (next: Tournament) => void;
}

interface UseSyncResult {
  status: SyncStatus;
  role: SyncRole;
  error: string | null;
  /** Owner side — opens a new session, returns the code for sharing. */
  createSession: () => Promise<string>;
  /** Viewer side — connects to an existing code (no write access). */
  joinSession: (code: string) => Promise<void>;
  /**
   * Drops the local session info. If the user was the owner, this also
   * fires a best-effort DELETE to invalidate the share code immediately;
   * viewers just disconnect locally and the snapshot self-cleans on TTL.
   */
  leaveSession: () => void;
}

const POLL_INTERVAL_MS = 3000;
const PUSH_DEBOUNCE_MS = 1000;
const BACKOFF_MAX_MS = 30_000;

export function useSync({ tournament, setSync, applyRemote }: UseSyncArgs): UseSyncResult {
  const sync = tournament.sync;
  const role: SyncRole = !sync?.enabled ? "none" : sync.ownerToken ? "owner" : "viewer";
  // Effects and callbacks key on these primitives, not on the `sync` object:
  // applied snapshots produce a fresh sync identity each time, but its fields
  // only change with the session itself.
  const shareCode = sync?.shareCode;
  const ownerToken = sync?.ownerToken;

  const { t } = useTranslation();
  // Async/long-lived paths (poll loop, push) capture `t` at effect-creation
  // time — keep it in a ref so a mid-session language switch still localises
  // freshly produced error messages.
  const tRef = useRef(t);
  // oxlint-disable-next-line react/refs -- latest-ref: async poll/push paths must localise with the newest `t`
  tRef.current = t;

  const [status, setStatus] = useState<SyncStatus>("disabled");
  const [error, setError] = useState<string | null>(null);
  const versionRef = useRef<number>(0);
  // Consecutive pushes that failed for a passing reason; drives the retry.
  const [failedPushes, setFailedPushes] = useState(0);

  // ---- Owner push ---------------------------------------------------------

  const lastPushedRef = useRef<string>("");
  const pushTimerRef = useRef<number | null>(null);
  const pushInFlightRef = useRef<boolean>(false);
  // Holds the latest tournament so window-level event listeners (e.g. `online`)
  // can read it without being re-registered on every render.
  const tournamentRef = useRef<Tournament>(tournament);
  useEffect(() => {
    tournamentRef.current = tournament;
  }, [tournament]);

  const doPush = useCallback(
    async (json: string, payload: Tournament): Promise<void> => {
      if (!shareCode || !ownerToken) return;
      if (pushInFlightRef.current) return;
      pushInFlightRef.current = true;
      try {
        // Loop instead of tail recursion: edits that arrived while a push was
        // in flight would otherwise sit in localStorage until the next user
        // edit triggers another push. Catch up immediately on success; a failed
        // push is retried with a growing delay (see `failedPushes`).
        let nextJson: string | null = json;
        let nextPayload: Tournament = payload;
        while (nextJson != null) {
          setStatus("connecting");
          let pushed = false;
          try {
            const res = await fetch(`/api/sync/${shareCode}`, {
              method: "PUT",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${ownerToken}`,
              },
              body: JSON.stringify({ tournament: nextPayload }),
            });
            if (!res.ok) {
              setStatus("error");
              setError(await readErrorMessage(res, tRef.current));
              // KV takes one write per second and key, so a quick second push
              // can fail. 4xx answers (expired code, wrong token) stay final.
              if (res.status === 429 || res.status >= 500) setFailedPushes((n) => n + 1);
              return;
            }
            const body = (await res.json()) as { version: number };
            versionRef.current = body.version;
            lastPushedRef.current = nextJson;
            setStatus("live");
            setError(null);
            setFailedPushes(0);
            pushed = true;
          } catch {
            setStatus("offline");
            setError(tRef.current("sync.error.network"));
            setFailedPushes((n) => n + 1);
          }
          if (!pushed) return;
          const latestPayload = stripSync(tournamentRef.current);
          const latestJson = JSON.stringify(latestPayload);
          if (latestJson === lastPushedRef.current) return;
          nextJson = latestJson;
          nextPayload = latestPayload;
        }
      } finally {
        pushInFlightRef.current = false;
      }
    },
    [shareCode, ownerToken],
  );

  useEffect(() => {
    if (role !== "owner" || !shareCode) return;
    const payload = stripSync(tournament);
    const json = JSON.stringify(payload);
    if (json === lastPushedRef.current) return;

    if (pushTimerRef.current != null) window.clearTimeout(pushTimerRef.current);
    pushTimerRef.current = window.setTimeout(() => {
      pushTimerRef.current = null;
      void doPush(json, payload);
    }, PUSH_DEBOUNCE_MS);

    return () => {
      if (pushTimerRef.current != null) window.clearTimeout(pushTimerRef.current);
    };
  }, [tournament, role, shareCode, doPush]);

  // Retry a failed push after a growing delay, and as soon as the browser
  // reports the connection is back. Otherwise the last score of a match would
  // not reach the viewers until the next edit.
  useEffect(() => {
    if (role !== "owner" || !shareCode) return;
    const flushPending = () => {
      const payload = stripSync(tournamentRef.current);
      const json = JSON.stringify(payload);
      if (json === lastPushedRef.current) return;
      if (pushInFlightRef.current) return;
      if (pushTimerRef.current != null) {
        window.clearTimeout(pushTimerRef.current);
        pushTimerRef.current = null;
      }
      void doPush(json, payload);
    };
    window.addEventListener("online", flushPending);
    const retryId =
      failedPushes > 0
        ? window.setTimeout(
            flushPending,
            Math.min(POLL_INTERVAL_MS * 2 ** (failedPushes - 1), BACKOFF_MAX_MS),
          )
        : undefined;
    return () => {
      window.removeEventListener("online", flushPending);
      window.clearTimeout(retryId);
    };
  }, [role, shareCode, doPush, failedPushes]);

  // ---- Viewer poll --------------------------------------------------------

  useEffect(() => {
    if (role !== "viewer" || !shareCode) return;
    // Re-attached to every applied snapshot so we stay in viewer mode.
    const viewerSync: SyncConfig = { shareCode, enabled: true };
    let cancelled = false;
    let timeoutId: number | null = null;
    let backoff = POLL_INTERVAL_MS;
    // Guard against overlapping fetches when visibilitychange/online wake the
    // loop while a request is still in flight.
    let inFlight = false;

    const poll = async (): Promise<void> => {
      if (cancelled || inFlight) return;
      // Pause polling when tab is hidden — picks up again on visibilitychange.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        timeoutId = window.setTimeout(poll, POLL_INTERVAL_MS);
        return;
      }
      inFlight = true;
      setStatus((s) => (s === "live" ? s : "connecting"));
      let stop = false;
      try {
        const url =
          versionRef.current > 0
            ? `/api/sync/${shareCode}?since=${versionRef.current}`
            : `/api/sync/${shareCode}`;
        const res = await fetch(url, { method: "GET" });
        if (cancelled) return;
        if (res.status === 304) {
          backoff = POLL_INTERVAL_MS;
          setStatus("live");
        } else if (res.status === 200) {
          const body = (await res.json()) as ReadResponse;
          // Disconnected meanwhile: applying it would reconnect.
          if (cancelled) return;
          versionRef.current = body.version;
          // Re-attach our local sync config so we stay in viewer mode.
          applyRemote({ ...body.tournament, sync: viewerSync });
          backoff = POLL_INTERVAL_MS;
          setStatus("live");
          setError(null);
        } else if (res.status === 404) {
          setStatus("error");
          setError(tRef.current("sync.error.notFound"));
          stop = true; // stop polling
        } else {
          setStatus("error");
          setError(tRef.current("sync.error.http", { status: res.status }));
          backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
        }
      } catch {
        if (cancelled) return;
        setStatus("offline");
        setError(tRef.current("sync.error.network"));
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      } finally {
        inFlight = false;
      }
      if (!cancelled && !stop) timeoutId = window.setTimeout(poll, backoff);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible" && !cancelled) {
        if (timeoutId != null) window.clearTimeout(timeoutId);
        void poll();
      }
    };
    const onOnline = () => {
      if (cancelled) return;
      backoff = POLL_INTERVAL_MS;
      if (timeoutId != null) window.clearTimeout(timeoutId);
      void poll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    void poll();
    return () => {
      cancelled = true;
      if (timeoutId != null) window.clearTimeout(timeoutId);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [role, shareCode, applyRemote]);

  // ---- Idle when disabled -------------------------------------------------

  useEffect(() => {
    if (role === "none") {
      // oxlint-disable-next-line react/set-state-in-effect -- status mirrors the session lifecycle; leaving it is an external transition
      setStatus("disabled");
      setError(null);
      setFailedPushes(0);
      versionRef.current = 0;
      lastPushedRef.current = "";
    }
  }, [role]);

  // ---- Public API ---------------------------------------------------------

  const createSession = useCallback(async (): Promise<string> => {
    setStatus("connecting");
    setError(null);
    let res: Response;
    try {
      res = await fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tournament: stripSync(tournament) }),
      });
    } catch {
      // Network failure — don't leave the UI stuck on 'connecting'.
      setStatus("offline");
      setError(t("sync.error.network"));
      throw new Error("create_network_error");
    }
    if (!res.ok) {
      setStatus("error");
      setError(await readErrorMessage(res, t));
      throw new Error(`create_failed_${res.status}`);
    }
    const body = (await res.json()) as CreateResponse;
    versionRef.current = body.version;
    lastPushedRef.current = JSON.stringify(stripSync(tournament));
    setSync({ shareCode: body.code, ownerToken: body.ownerToken, enabled: true });
    setStatus("live");
    return body.code;
  }, [tournament, t, setSync]);

  const joinSession = useCallback(
    async (code: string): Promise<void> => {
      const trimmed = code.trim().toUpperCase();
      // The owner opened their own link or QR code: joining would replace the
      // owner token with a read-only session nobody could edit any more.
      if (trimmed === shareCode && ownerToken) return;
      setStatus("connecting");
      setError(null);
      let res: Response;
      try {
        res = await fetch(`/api/sync/${trimmed}`, { method: "GET" });
      } catch {
        // Network failure — surface it instead of hanging on 'connecting'.
        setStatus("offline");
        setError(t("sync.error.network"));
        throw new Error("join_network_error");
      }
      if (res.status === 404) {
        setStatus("error");
        setError(t("sync.error.notFound"));
        throw new Error("not_found");
      }
      if (!res.ok) {
        setStatus("error");
        setError(await readErrorMessage(res, t));
        throw new Error(`join_failed_${res.status}`);
      }
      const body = (await res.json()) as ReadResponse;
      versionRef.current = body.version;
      const newSync: SyncConfig = { shareCode: trimmed, enabled: true };
      applyRemote({ ...body.tournament, sync: newSync });
      setStatus("live");
    },
    [applyRemote, t, shareCode, ownerToken],
  );

  const leaveSession = useCallback(() => {
    // Best-effort: if we're the owner, ask the server to drop the snapshot so
    // the share code stops working immediately (matches the button's "Code
    // wird ungültig" promise). Failure is non-fatal — the entry self-cleans
    // after the KV TTL anyway.
    if (shareCode && ownerToken) {
      void fetch(`/api/sync/${shareCode}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ownerToken}` },
        keepalive: true,
      }).catch(() => {
        /* swallow — local cleanup still proceeds */
      });
    }
    setSync(undefined);
    setStatus("disabled");
    setError(null);
    versionRef.current = 0;
    lastPushedRef.current = "";
  }, [setSync, shareCode, ownerToken]);

  return {
    status,
    role,
    error,
    createSession,
    joinSession,
    leaveSession,
  };
}

/** Reads `{message}` or `{error}` from a JSON error body, falling back to HTTP status. */
async function readErrorMessage(
  res: Response,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
): Promise<string> {
  try {
    const body = (await res.clone().json()) as { message?: string; error?: string };
    if (body?.message) return body.message;
    if (body?.error) return body.error;
  } catch {
    // Non-JSON body — fall through.
  }
  return t("sync.error.http", { status: res.status });
}

/** Returns a tournament copy with `sync` stripped — never sent to server. */
function stripSync(t: Tournament): Tournament {
  if (!t.sync) return t;
  const { sync: _omit, ...rest } = t;
  void _omit;
  return rest as Tournament;
}
