import React from "react";

const STATUS_DOTS = {
  running: "bg-[#3B82F6] shadow-[0_0_8px_#3B82F6]",
  paused: "bg-amber-400 shadow-[0_0_8px_#fbbf24]",
  completed: "bg-emerald-400 shadow-[0_0_8px_#34d399]",
  partial: "bg-teal-400 shadow-[0_0_8px_#2dd4bf]",
  failed: "bg-rose-500 shadow-[0_0_8px_#f43f5e]",
};

function relativeTime(iso) {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export default function TaskHistory({ tasks, activeTaskId, onSelect, onRefresh }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mb-3 flex items-center justify-between px-1">
        <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#A3A3A3]">
          Task History
        </span>
        <button
          type="button"
          onClick={onRefresh}
          title="Refresh task history"
          className="rounded-lg px-2 py-0.5 text-[11px] text-[#A3A3A3] transition hover:bg-[#525252]/30 hover:text-white"
        >
          Refresh
        </button>
      </div>

      {tasks.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[#525252]/40 p-4 text-center text-xs text-[#A3A3A3]">
          No tasks recorded yet.
        </div>
      ) : (
        <ul className="flex-1 space-y-2 overflow-y-auto pr-1">
          {tasks.map((task) => {
            const isActive = task.id === activeTaskId;
            const dotClass = STATUS_DOTS[task.status] || STATUS_DOTS.running;
            return (
              <li key={task.id}>
                <button
                  type="button"
                  onClick={() => onSelect(task.id)}
                  className={`w-full rounded-xl border px-3.5 py-2.5 text-left transition ${
                    isActive
                      ? "border-[#3B82F6] bg-[#3B82F6]/10 shadow-[0_0_15px_rgba(59,130,246,0.18)]"
                      : "border-[#525252]/40 bg-[#000000]/40 hover:border-[#525252]/70 hover:bg-[#525252]/20"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <span
                      className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${dotClass}`}
                      title={task.status}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-white">
                        {task.instruction}
                      </p>
                      <div className="mt-1 flex items-center justify-between text-[10px] text-[#A3A3A3]">
                        <span className="capitalize">{task.status}</span>
                        <span>{relativeTime(task.created_at)}</span>
                      </div>
                    </div>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
