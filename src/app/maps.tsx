import { useState } from "react";

import type { BoardInfo } from "../shared/boards";
import { colors } from "./canvas/palette";

export function MapThumb({ board }: { board: BoardInfo }) {
  const nodes = board.thumbnail?.nodes ?? [];
  const links = board.thumbnail?.links ?? [];
  if (!nodes.length)
    return <span className="flux-thumb flux-thumb-empty" aria-hidden="true" />;
  const at = new Map(nodes.map((n) => [n.id, n]));
  const pad = 24;
  const minX = Math.min(...nodes.map((n) => n.x - n.width / 2)) - pad;
  const minY = Math.min(...nodes.map((n) => n.y - n.height / 2)) - pad;
  const maxX = Math.max(...nodes.map((n) => n.x + n.width / 2)) + pad;
  const maxY = Math.max(...nodes.map((n) => n.y + n.height / 2)) + pad;
  return (
    <svg
      className="flux-thumb"
      data-thumbnail={board.id}
      viewBox={[minX, minY, maxX - minX, maxY - minY].join(" ")}
      aria-hidden="true"
    >
      {links.map((l) => {
        const a = at.get(l.from),
          b = at.get(l.to);
        if (!a || !b) return null;
        return (
          <line
            key={l.id}
            x1={a.x}
            y1={a.y}
            x2={b.x}
            y2={b.y}
            stroke="#678397"
            strokeWidth="5"
          />
        );
      })}
      {nodes.map((n) => (
        <rect
          key={n.id}
          x={n.x - n.width / 2}
          y={n.y - n.height / 2}
          width={n.width}
          height={n.height}
          rx="22"
          fill="#142332"
          stroke={colors[n.color as keyof typeof colors] ?? "#79caff"}
          strokeWidth="8"
        />
      ))}
    </svg>
  );
}

function when(at: number) {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 60) return "Just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60)
    return minutes + (minutes === 1 ? " minute ago" : " minutes ago");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + (hours === 1 ? " hour ago" : " hours ago");
  const days = Math.floor(hours / 24);
  if (days === 1) return "Yesterday";
  if (days < 7) return days + " days ago";
  return new Date(at).toLocaleDateString();
}

type Actions = {
  open: (board: string) => Promise<void>;
  archive: (board: string, archived: boolean) => Promise<void>;
  remove: (board: string) => Promise<void>;
};

export function MapList({
  maps,
  current,
  now,
  actions,
  showNew,
  create,
}: {
  maps: BoardInfo[];
  current?: string;
  now?: number;
  actions: Actions;
  showNew?: boolean;
  create?: () => Promise<void>;
}) {
  const [archived, showArchived] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const [error, fail] = useState("");
  const active = maps
    .filter((m) => !m.archived)
    .sort((a, b) => b.lastActivity - a.lastActivity);
  const older = maps
    .filter((m) => m.archived)
    .sort((a, b) => b.lastActivity - a.lastActivity);
  async function run(action: () => Promise<void>) {
    fail("");
    try {
      await action();
      setConfirm(undefined);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  }
  const row = (m: BoardInfo) => (
    <div
      key={m.id}
      className="flux-map-row"
      data-board={m.id}
      data-selected={m.id === current || undefined}
    >
      <button
        className="flux-map-open"
        aria-label={"Open map " + m.name}
        title={"Open map " + m.name}
        onClick={() => void run(() => actions.open(m.id))}
      >
        <MapThumb board={m} />
        <span className="flux-map-label">
          <strong>
            {m.id === current ? "✓ " : ""}
            {m.name}
          </strong>
          <small>{when(m.lastActivity)}</small>
        </span>
      </button>
      <button
        className="flux-map-action"
        aria-label={(m.archived ? "Restore map " : "Archive map ") + m.name}
        onClick={() => void run(() => actions.archive(m.id, !m.archived))}
      >
        {m.archived ? "Restore" : "Archive"}
      </button>
      <button
        className="flux-map-action flux-map-delete"
        aria-label={"Delete map " + m.name}
        onClick={() => setConfirm(m.id)}
      >
        Delete
      </button>
      {confirm === m.id && (
        <div
          className="flux-map-confirm"
          role="alertdialog"
          aria-label={"Confirm delete " + m.name}
        >
          <span>
            Delete “{m.name}”? Its results, tasks and sessions will be erased.
          </span>
          <button
            aria-label={"Cancel delete map " + m.name}
            onClick={() => setConfirm(undefined)}
          >
            Cancel
          </button>
          <button
            aria-label={"Confirm delete map " + m.name}
            onClick={() => void run(() => actions.remove(m.id))}
          >
            Delete map
          </button>
        </div>
      )}
    </div>
  );
  return (
    <div className="flux-map-list" data-now={now}>
      {error && (
        <div role="alert" className="flux-map-error">
          {error}
        </div>
      )}
      {active.map(row)}
      {!active.length && !older.length && <small>No maps yet.</small>}
      <div className="flux-map-footer">
        {showNew && (
          <button
            aria-label="New map"
            onClick={() => void run(() => create!())}
          >
            + New map
          </button>
        )}
        {!!older.length && (
          <button
            aria-label="Archived maps"
            aria-expanded={archived}
            onClick={() => showArchived(!archived)}
          >
            Archived maps ({older.length})
          </button>
        )}
      </div>
      {archived && <div className="flux-map-archived">{older.map(row)}</div>}
    </div>
  );
}

export function MapPicker({
  maps,
  board,
  current,
  actions,
  create,
}: {
  maps: BoardInfo[];
  board: string;
  current?: string;
  actions: Actions;
  create: () => Promise<void>;
}) {
  const out = maps.find((m) => m.id === board);
  return (
    <details className="flux-maps">
      <summary aria-label="Choose map">{out?.name ?? "Maps"}</summary>
      <div className="flux-maps-panel">
        <MapList
          maps={maps}
          current={current ?? board}
          actions={actions}
          showNew
          create={create}
        />
      </div>
    </details>
  );
}
