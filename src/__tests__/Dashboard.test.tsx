import { fireEvent, render, screen } from "@testing-library/react";
import { useEffect, useState } from "react";
import { beforeAll, expect, it } from "vitest";
import { Dashboard } from "../components/Dashboard";
import { defaultTournament } from "../storage";
import type { Round, Tournament } from "../types";

const noop = () => undefined;
const players = ["a", "b", "c", "d"].map((id) => ({ id, name: id, gender: "F" as const }));
const round = (index: number): Round => ({
  index,
  matches: [{ court: 1, teamA: { players: ["a", "b"] }, teamB: { players: ["c", "d"] } }],
  resting: [],
});

function Live({ onChange }: { onChange: (t: Tournament) => void }) {
  const [t, setT] = useState<Tournament>({
    ...defaultTournament(),
    players,
    schedule: [round(1), round(2)],
  });
  useEffect(() => onChange(t), [t, onChange]);
  return (
    <Dashboard
      tournament={t}
      isOwner
      onTimerMinutes={noop}
      onBellVariant={noop}
      onMatchScore={(index, court, scoreA, scoreB) =>
        setT((prev) => ({
          ...prev,
          schedule: prev.schedule.map((r) =>
            r.index !== index
              ? r
              : {
                  ...r,
                  matches: r.matches.map((m) => (m.court === court ? { ...m, scoreA, scoreB } : m)),
                },
          ),
        }))
      }
      onGroupScore={noop}
      onBracketScore={noop}
      onGotoSetup={noop}
      onGotoSchedule={noop}
      onGenerate={noop}
    />
  );
}

beforeAll(() => {
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
});

it("writes a two-digit score into the match it was typed for", () => {
  let current = defaultTournament();
  const onChange = (t: Tournament) => {
    current = t;
  };
  render(<Live onChange={onChange} />);
  fireEvent.click(screen.getByRole("button", { name: /a & b.*c & d/ }));
  for (const key of ["8", "1", "0"]) fireEvent.click(screen.getByRole("button", { name: key }));
  fireEvent.click(screen.getByRole("button", { name: /Fertig|Done/ }));

  const scores = current.schedule.map((r) => [r.matches[0]?.scoreA, r.matches[0]?.scoreB]);
  expect(scores).toEqual([
    [8, 10],
    [undefined, undefined],
  ]);
});
