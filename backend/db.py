"""SQLite persistence layer for Z-Operator using Python stdlib sqlite3."""

from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Optional

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "z_operator.db"


def utc_now_iso() -> str:
    """Return the current UTC timestamp in ISO-8601 format."""
    return datetime.now(timezone.utc).isoformat()


@contextmanager
def get_conn() -> Iterator[sqlite3.Connection]:
    """Open a SQLite connection with row access by column name."""
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def _ensure_column(conn: sqlite3.Connection, table: str, column: str, ddl: str) -> None:
    """Add a column to an existing SQLite table if it is missing."""
    existing = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    if column not in existing:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")


def init_db() -> None:
    """Create or migrate database tables without losing existing history."""
    with get_conn() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS tasks (
                id TEXT PRIMARY KEY,
                instruction TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL,
                completed_at TEXT,
                elapsed_ms INTEGER,
                approval_wait_ms INTEGER,
                model_name TEXT,
                report_json TEXT
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS steps (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id TEXT NOT NULL,
                step_index INTEGER NOT NULL,
                action_type TEXT NOT NULL,
                description TEXT NOT NULL,
                status TEXT NOT NULL,
                screenshot_path TEXT,
                timestamp TEXT NOT NULL,
                duration_ms INTEGER,
                FOREIGN KEY (task_id) REFERENCES tasks(id)
            )
            """
        )
        # Safe migrations for pre-existing databases
        _ensure_column(conn, "tasks", "completed_at", "TEXT")
        _ensure_column(conn, "tasks", "elapsed_ms", "INTEGER")
        _ensure_column(conn, "tasks", "approval_wait_ms", "INTEGER")
        _ensure_column(conn, "tasks", "model_name", "TEXT")
        _ensure_column(conn, "steps", "duration_ms", "INTEGER")

        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_steps_task_id
            ON steps(task_id, step_index)
            """
        )


def create_task(
    task_id: str,
    instruction: str,
    status: str = "running",
    model_name: Optional[str] = None,
) -> dict[str, Any]:
    """Insert a new task row and return it as a dict."""
    created_at = utc_now_iso()
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO tasks (id, instruction, status, created_at, completed_at, elapsed_ms, approval_wait_ms, model_name, report_json)
            VALUES (?, ?, ?, ?, NULL, NULL, 0, ?, NULL)
            """,
            (task_id, instruction, status, created_at, model_name),
        )
    return {
        "id": task_id,
        "instruction": instruction,
        "status": status,
        "created_at": created_at,
        "completed_at": None,
        "elapsed_ms": None,
        "approval_wait_ms": 0,
        "model_name": model_name,
        "report_json": None,
    }


def update_task_status(
    task_id: str,
    status: str,
    report_json: Optional[str] = None,
    *,
    completed_at: Optional[str] = None,
    elapsed_ms: Optional[int] = None,
    approval_wait_ms: Optional[int] = None,
    model_name: Optional[str] = None,
) -> None:
    """Update a task's status and optionally store report and timing metadata."""
    fields = ["status = ?"]
    params: list[Any] = [status]
    if report_json is not None:
        fields.append("report_json = ?")
        params.append(report_json)
    if completed_at is not None:
        fields.append("completed_at = ?")
        params.append(completed_at)
    if elapsed_ms is not None:
        fields.append("elapsed_ms = ?")
        params.append(elapsed_ms)
    if approval_wait_ms is not None:
        fields.append("approval_wait_ms = ?")
        params.append(approval_wait_ms)
    if model_name is not None:
        fields.append("model_name = ?")
        params.append(model_name)
    params.append(task_id)
    with get_conn() as conn:
        conn.execute(f"UPDATE tasks SET {', '.join(fields)} WHERE id = ?", params)


def list_tasks() -> list[dict[str, Any]]:
    """Return all tasks ordered newest first."""
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT id, instruction, status, created_at, completed_at, elapsed_ms, approval_wait_ms, model_name, report_json
            FROM tasks
            ORDER BY created_at DESC
            """
        ).fetchall()
    return [dict(r) for r in rows]


def get_task(task_id: str) -> Optional[dict[str, Any]]:
    """Return a single task row by id, or None if missing."""
    with get_conn() as conn:
        row = conn.execute(
            """
            SELECT id, instruction, status, created_at, completed_at, elapsed_ms, approval_wait_ms, model_name, report_json
            FROM tasks
            WHERE id = ?
            """,
            (task_id,),
        ).fetchone()
    return dict(row) if row else None


def upsert_step(
    task_id: str,
    step_index: int,
    action_type: str,
    description: str,
    status: str,
    screenshot_path: Optional[str] = None,
    timestamp: Optional[str] = None,
    duration_ms: Optional[int] = None,
) -> dict[str, Any]:
    """Insert or update a step for (task_id, step_index) and return it."""
    ts = timestamp or utc_now_iso()
    with get_conn() as conn:
        existing = conn.execute(
            "SELECT id, screenshot_path, duration_ms FROM steps WHERE task_id = ? AND step_index = ?",
            (task_id, step_index),
        ).fetchone()
        if existing:
            final_shot = screenshot_path if screenshot_path is not None else existing["screenshot_path"]
            final_dur = duration_ms if duration_ms is not None else existing["duration_ms"]
            conn.execute(
                """
                UPDATE steps
                SET action_type = ?, description = ?, status = ?, screenshot_path = ?, timestamp = ?, duration_ms = ?
                WHERE id = ?
                """,
                (action_type, description, status, final_shot, ts, final_dur, existing["id"]),
            )
            screenshot_path = final_shot
            duration_ms = final_dur
        else:
            conn.execute(
                """
                INSERT INTO steps (task_id, step_index, action_type, description, status, screenshot_path, timestamp, duration_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (task_id, step_index, action_type, description, status, screenshot_path, ts, duration_ms),
            )
    return {
        "step_index": step_index,
        "action_type": action_type,
        "description": description,
        "status": status,
        "screenshot_path": screenshot_path,
        "timestamp": ts,
        "duration_ms": duration_ms,
    }


def list_steps(task_id: str) -> list[dict[str, Any]]:
    """Return all steps for a task ordered by step_index ascending."""
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT step_index, action_type, description, status, screenshot_path, timestamp, duration_ms
            FROM steps
            WHERE task_id = ?
            ORDER BY step_index ASC
            """,
            (task_id,),
        ).fetchall()
    return [dict(r) for r in rows]
