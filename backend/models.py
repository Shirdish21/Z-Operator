"""Pydantic models for Z-Operator API requests, responses, and reports."""

from __future__ import annotations

from typing import Any, Literal, Optional
from pydantic import BaseModel, Field


TaskStatus = Literal["running", "paused", "completed", "partial", "failed"]


class TaskCreate(BaseModel):
    """Payload for starting a new autonomous browser task."""
    instruction: str = Field(..., min_length=1, description="Natural-language task for the agent")


class StepOut(BaseModel):
    """A single recorded execution step for a task."""
    step_index: int
    action_type: Literal["readonly", "write", "consequential"]
    description: str
    status: Literal["pending", "approved", "rejected", "done", "error", "paused"]
    screenshot_path: Optional[str] = None
    timestamp: str
    duration_ms: Optional[int] = None


class TaskOut(BaseModel):
    """Summary representation of a task."""
    id: str
    instruction: str
    status: TaskStatus
    created_at: str
    completed_at: Optional[str] = None
    elapsed_ms: Optional[int] = None
    approval_wait_ms: Optional[int] = None
    model_name: Optional[str] = None
    report_json: Optional[str] = None


class TaskDetailOut(TaskOut):
    """Task representation including its ordered list of steps."""
    steps: list[StepOut] = Field(default_factory=list)


class ApprovalDecision(BaseModel):
    """Human decision sent to unblock a paused action."""
    decision: Literal["approve", "reject"]
    reason: Optional[str] = None


class ExtractedRecord(BaseModel):
    """Generic structured record extracted from a web page table (e.g. CRM enquiries)."""
    name: Optional[str] = None
    email: Optional[str] = None
    enquiry: Optional[str] = None
    timestamp: Optional[str] = None


class AgentOutput(BaseModel):
    """Compact structured output requested from browser-use's Agent."""
    summary: str = Field(default="", description="Concise summary of actual verified actions performed")
    records: list[dict[str, Any]] = Field(
        default_factory=list,
        description="Actual records extracted from the page table (never fabricated)",
    )
    actions_performed: list[str] = Field(
        default_factory=list,
        description="List of actual browser actions completed",
    )
    errors: list[str] = Field(
        default_factory=list,
        description="Any errors, rejections, or incomplete objectives",
    )


class TaskReport(BaseModel):
    """Full structured JSON report stored for each task."""
    task_id: str = ""
    instruction: str = ""
    status: str = "failed"
    model: str = ""
    summary: str = ""
    records: list[dict[str, Any]] = Field(default_factory=list)
    actions_performed: list[dict[str, Any]] = Field(default_factory=list)
    approval_decisions: list[dict[str, Any]] = Field(default_factory=list)
    steps: list[dict[str, Any]] = Field(default_factory=list)
    screenshots: list[str] = Field(default_factory=list)
    errors: list[str] = Field(default_factory=list)
    verification: dict[str, Any] = Field(default_factory=dict)
    timings: dict[str, Any] = Field(default_factory=dict)
    metadata: dict[str, Any] = Field(default_factory=dict)
