"""FastAPI backend for Z-Operator autonomous browser agent console."""

from __future__ import annotations

import asyncio
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

import db
from agent import SCREENSHOTS_DIR, get_configured_model, run_agent_task
from models import ApprovalDecision, TaskCreate, TaskDetailOut, TaskOut

BASE_DIR = Path(__file__).resolve().parent
DEMO_DIR = BASE_DIR.parent / "demo"

load_dotenv(BASE_DIR / ".env")

# In-memory registry: task_id -> { "queue": asyncio.Queue, "ws_clients": list[WebSocket] }
TASK_RUNTIME: dict[str, dict[str, Any]] = {}


def _ensure_runtime(task_id: str) -> dict[str, Any]:
    if task_id not in TASK_RUNTIME:
        TASK_RUNTIME[task_id] = {
            "queue": asyncio.Queue(),
            "ws_clients": [],
        }
    return TASK_RUNTIME[task_id]


async def _broadcast(task_id: str, event: dict[str, Any]) -> None:
    runtime = _ensure_runtime(task_id)
    dead: list[WebSocket] = []
    for ws in list(runtime["ws_clients"]):
        try:
            await ws.send_json(event)
        except Exception:
            dead.append(ws)
    for ws in dead:
        if ws in runtime["ws_clients"]:
            runtime["ws_clients"].remove(ws)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    db.init_db()
    SCREENSHOTS_DIR.mkdir(parents=True, exist_ok=True)
    DEMO_DIR.mkdir(parents=True, exist_ok=True)
    yield


app = FastAPI(title="Z-Operator API", version="1.0.0", lifespan=lifespan)

# CORS for Vite dev server
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Mount static directories
SCREENSHOTS_DIR.mkdir(parents=True, exist_ok=True)
DEMO_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/demo", StaticFiles(directory=str(DEMO_DIR), html=True), name="demo")
app.mount("/screenshots", StaticFiles(directory=str(SCREENSHOTS_DIR)), name="screenshots")


@app.get("/api/health")
async def health_check() -> dict[str, str]:
    """Simple health probe."""
    return {"status": "ok"}


@app.post("/api/tasks", response_model=TaskOut)
async def create_task(payload: TaskCreate) -> dict[str, Any]:
    """Create a task row, start the background agent run, and return TaskOut."""
    task_id = str(uuid.uuid4())
    model_name = get_configured_model()
    task = db.create_task(
        task_id=task_id,
        instruction=payload.instruction.strip(),
        status="running",
        model_name=model_name,
    )
    runtime = _ensure_runtime(task_id)

    async def emit(event: dict[str, Any]) -> None:
        await _broadcast(task_id, event)

    asyncio.create_task(
        run_agent_task(
            task_id=task_id,
            instruction=task["instruction"],
            approval_queue=runtime["queue"],
            emit=emit,
        )
    )
    return task


@app.get("/api/tasks", response_model=list[TaskOut])
async def list_tasks() -> list[dict[str, Any]]:
    """Return all tasks ordered newest first."""
    return db.list_tasks()


@app.get("/api/tasks/{task_id}", response_model=TaskDetailOut)
async def get_task_detail(task_id: str) -> dict[str, Any]:
    """Return task details together with all recorded steps."""
    task = db.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    steps = db.list_steps(task_id)
    return {**task, "steps": steps}


@app.post("/api/tasks/{task_id}/approve")
async def approve_task_step(task_id: str, decision: ApprovalDecision) -> dict[str, bool]:
    """Push a human approve/reject decision into the task's approval queue."""
    task = db.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    runtime = _ensure_runtime(task_id)
    await runtime["queue"].put(
        {
            "decision": decision.decision,
            "reason": decision.reason,
        }
    )
    return {"ok": True}


@app.get("/api/tasks/{task_id}/report")
async def get_task_report(task_id: str) -> JSONResponse:
    """Return the stored report_json for a task."""
    task = db.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    return JSONResponse(content={"report_json": task.get("report_json")})


@app.websocket("/ws/tasks/{task_id}")
async def task_websocket(websocket: WebSocket, task_id: str) -> None:
    """Stream existing steps on connect, then broadcast live agent events."""
    await websocket.accept()
    runtime = _ensure_runtime(task_id)
    runtime["ws_clients"].append(websocket)

    try:
        # Replay existing steps on connect so refreshing or selecting a task restores timeline
        for step in db.list_steps(task_id):
            await websocket.send_json({"type": "step_update", "step": step})

        task = db.get_task(task_id)
        if task:
            if task["status"] == "paused":
                paused_steps = [s for s in db.list_steps(task_id) if s["status"] == "paused"]
                if paused_steps:
                    await websocket.send_json({"type": "approval_required", "step": paused_steps[-1]})
            elif task["status"] in ("completed", "partial"):
                await websocket.send_json(
                    {"type": "task_complete", "report": task.get("report_json"), "status": task["status"]}
                )
            elif task["status"] == "failed":
                await websocket.send_json({"type": "task_failed", "error": "Task failed. Check timeline for details."})

        # Keep socket open until client disconnects
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        if websocket in runtime["ws_clients"]:
            runtime["ws_clients"].remove(websocket)
