"""browser-use 1.0.12 agent wrapper with Gemini 3.8 Flash, real screenshots, approval gate, and objective verification."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any, Awaitable, Callable, Literal, Optional

from dotenv import load_dotenv

import db
from models import AgentOutput, TaskReport

BASE_DIR = Path(__file__).resolve().parent
SCREENSHOTS_DIR = BASE_DIR / "screenshots"
DEMO_URL = "http://localhost:8000/demo/crm.html"

# Official configured Gemini model — never silently fall back to another model.
DEFAULT_MODEL = "gemini-3.8-flash"
AGENT_MAX_STEPS = 18
AGENT_TIMEOUT_SECONDS = 180.0
SCREENSHOT_TIMEOUT_SECONDS = 5.0

load_dotenv(BASE_DIR / ".env")
logger = logging.getLogger("z_operator.agent")

ActionType = Literal["readonly", "write", "consequential"]
EmitFn = Callable[[dict[str, Any]], Awaitable[None]]

CONSEQUENTIAL_KEYWORDS = (
    "delete",
    "remove",
    "pay",
    "purchase",
    "checkout",
    "send",
    "publish",
    "confirm",
    "destroy",
    "drop",
)
WRITE_KEYWORDS = (
    "fill",
    "type",
    "input",
    "enter",
    "select",
    "choose",
    "write",
    "set value",
    "paste",
    "submit",
    "add ",
    "create ",
    "update ",
    "modify",
    "save ",
)


def get_configured_model() -> str:
    """Return the explicitly configured Gemini model ID (default: gemini-3.8-flash)."""
    load_dotenv(BASE_DIR / ".env", override=True)
    return os.getenv("GEMINI_MODEL", DEFAULT_MODEL).strip() or DEFAULT_MODEL


def classify_action(description: str, hint: Optional[str] = None) -> ActionType:
    """Classify an action into readonly, write, or consequential."""
    text = (description or "").lower()
    if hint in ("consequential", "write", "readonly"):
        # Never downgrade an obviously sensitive action
        if hint == "readonly" and any(kw in text for kw in CONSEQUENTIAL_KEYWORDS):
            return "consequential"
        if hint == "readonly" and any(kw in text for kw in WRITE_KEYWORDS):
            return "write"
        return hint  # type: ignore[return-value]
    if any(kw in text for kw in CONSEQUENTIAL_KEYWORDS):
        return "consequential"
    if any(kw in text for kw in WRITE_KEYWORDS):
        return "write"
    return "readonly"


def save_screenshot_bytes(
    task_id: str,
    step_index: int,
    img_bytes: bytes,
    ext: str = "jpg",
) -> tuple[str, str]:
    """Save screenshot bytes to backend/screenshots/{task_id}/{step_index}.{ext}."""
    task_dir = SCREENSHOTS_DIR / task_id
    task_dir.mkdir(parents=True, exist_ok=True)
    file_path = task_dir / f"{step_index}.{ext}"
    file_path.write_bytes(img_bytes)
    public_path = f"/screenshots/{task_id}/{step_index}.{ext}"
    b64 = base64.b64encode(img_bytes).decode("ascii")
    return public_path, b64


async def capture_browser_screenshot(
    browser: Any,
    task_id: str,
    step_index: int,
) -> tuple[Optional[str], Optional[str]]:
    """Capture a screenshot directly from browser-use 1.0.12's live Chromium daemon."""
    if browser is None or not hasattr(browser, "_screenshot"):
        return None, None
    try:
        img_bytes = await asyncio.to_thread(browser._screenshot, SCREENSHOT_TIMEOUT_SECONDS)
        if not img_bytes:
            return None, None
        return save_screenshot_bytes(task_id, step_index, img_bytes, ext="jpg")
    except Exception as exc:
        logger.debug("Screenshot capture failed for task=%s step=%s: %s", task_id, step_index, exc)
        return None, None


def _cdp_eval_sync(browser: Any, expression: str, timeout: float = 5.0) -> Any:
    """Evaluate a read-only JS expression against the active browser-use daemon tab."""
    from browser_use.browser.browser import _daemon_request

    res = _daemon_request(
        browser._daemon_name(),
        {
            "method": "Runtime.evaluate",
            "params": {"expression": expression, "returnByValue": True},
            "session_id": None,
        },
        timeout=timeout,
    )
    return res.get("result", {}).get("result", {}).get("value")


async def read_dom_table_records(browser: Any) -> list[dict[str, Any]]:
    """Read structured table rows from the current live page via CDP (no LLM call)."""
    if browser is None:
        return []
    js = r"""
    (() => {
      const tables = Array.from(document.querySelectorAll('table'));
      if (!tables.length) return [];
      const table = tables[tables.length - 1];
      const headers = Array.from(table.querySelectorAll('thead th')).map(th => th.innerText.trim());
      const rows = Array.from(table.querySelectorAll('tbody tr'));
      return rows.map(tr => {
        const cells = Array.from(tr.querySelectorAll('td')).map(td => td.innerText.trim());
        const obj = {};
        if (headers.length === cells.length && headers.length > 0) {
          headers.forEach((h, i) => { obj[h] = cells[i]; });
        } else {
          cells.forEach((c, i) => { obj[`col_${i + 1}`] = c; });
        }
        return obj;
      }).filter(r => Object.values(r).some(v => v && v.length > 0));
    })()
    """
    try:
        value = await asyncio.to_thread(_cdp_eval_sync, browser, js, 5.0)
        return value if isinstance(value, list) else []
    except Exception as exc:
        logger.debug("DOM table inspection skipped: %s", exc)
        return []


def _parse_instruction_objectives(instruction: str) -> dict[str, Any]:
    """Infer verifiable objectives from the natural-language instruction."""
    lower = instruction.lower()
    wants_extract = any(k in lower for k in ("extract", "all records", "table", "report", "list"))
    wants_submit = any(k in lower for k in ("submit", "add a customer", "add customer", "fill the form"))
    wants_approval = any(k in lower for k in ("approval", "approve", "human approval", "submit"))
    emails = re.findall(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", instruction)
    name_match = re.search(r"Name\s*[:=]\s*([^\n,;]+)", instruction, flags=re.IGNORECASE)
    enquiry_match = re.search(r"Enquiry\s*[:=]\s*([^\n;]+)", instruction, flags=re.IGNORECASE)
    return {
        "wants_extract": wants_extract,
        "wants_submit": wants_submit,
        "wants_approval": wants_approval,
        "expected_email": emails[0].strip() if emails else None,
        "expected_name": name_match.group(1).strip().rstrip(".") if name_match else None,
        "expected_enquiry": enquiry_match.group(1).strip().rstrip(".") if enquiry_match else None,
    }


def _record_has_expected_fields(records: list[dict[str, Any]]) -> bool:
    """Verify extracted records contain meaningful CRM fields (Name, Email, Enquiry)."""
    if not records:
        return False
    required = {"name", "email", "enquiry"}
    for r in records:
        if not isinstance(r, dict):
            continue
        keys = {str(k).strip().lower() for k in r.keys()}
        if required.issubset(keys):
            return True
    return False


def _find_record_by_email(records: list[dict[str, Any]], email: str) -> Optional[dict[str, Any]]:
    target = email.strip().lower()
    for r in records:
        if not isinstance(r, dict):
            continue
        for k, v in r.items():
            if str(k).strip().lower() == "email" and str(v).strip().lower() == target:
                return r
    return None


def _build_system_extension(demo_url: str) -> str:
    """System prompt rules enforcing genuine multi-step execution, approval, and verification."""
    return f"""
You are Z-Operator, an autonomous browser agent running inside a live monitored console.
Default local CRM URL (if user mentions local CRM without a URL): {demo_url}

Rules for fast, accurate, verified execution:
1. Perform ALL requested steps in the real browser. NEVER stop right after navigating and claim completion.
2. Call `record_step(action_type, description, status)` after each meaningful milestone (navigate, extract existing records, fill form fields, submit form, verify new record, final extraction).
   - `readonly`: navigate, inspect, extract, read
   - `write`: fill, type, select, modify, submit
   - `consequential`: delete, remove, purchase, pay, send, confirm
3. If the task involves submitting a form, modifying persisted data, or any consequential action, you MUST call `request_human_approval(description, action_type)` BEFORE clicking Submit / Confirm / Delete / Pay / Send.
   - Do NOT click the Submit button or submit the form until `request_human_approval` returns `APPROVED`.
   - If `request_human_approval` returns `REJECTED`, DO NOT submit or perform that action. Immediately skip it, explain the rejection honestly in your summary/errors, and finish with the actual records currently on the page.
4. After an approved submission, inspect the live page table again to verify the new record actually appears, and extract ALL table records into the final `records` list.
5. When calling `js(expression)` inside the Python tool, expressions are evaluated as-is by CDP Runtime.evaluate (NOT Playwright's page.evaluate). Always invoke arrow functions immediately as an IIFE — `js("(() => {{ ...; return result; }})()")` — never pass an uninvoked `() => {{ ... }}` function (which returns `{{}}` and causes KeyError).
6. Minimize unnecessary waits or repeated inspections of unchanged pages. Be direct and concise.
7. NEVER fabricate extracted records or claim an unperformed action succeeded.
""".strip()


async def run_agent_task(
    task_id: str,
    instruction: str,
    approval_queue: asyncio.Queue[dict[str, Any]],
    emit: EmitFn,
) -> None:
    """Execute a task with browser-use + Gemini 3.8 Flash, full timing instrumentation, and objective verification."""
    task_t0 = time.perf_counter()
    model_name = get_configured_model()
    load_dotenv(BASE_DIR / ".env", override=True)
    api_key = os.getenv("GOOGLE_API_KEY", "").strip()

    db.update_task_status(task_id, "running", model_name=model_name)

    step_counter = 0
    last_step_t = task_t0
    approval_wait_ms_total = 0
    approval_decisions: list[dict[str, Any]] = []
    recorded_steps: list[dict[str, Any]] = []
    screenshots: list[str] = []
    errors: list[str] = []
    timings: dict[str, Any] = {
        "agent_init_ms": 0,
        "browser_start_ms": 0,
        "agent_loop_ms": 0,
        "approval_wait_ms": 0,
        "verification_ms": 0,
        "report_gen_ms": 0,
        "total_ms": 0,
        "execution_ms": 0,
        "model_calls": 0,
        "avg_api_call_ms": None,
        "api_calls": [],
        "retries": 0,
    }
    browser: Any = None
    live_dom_records_before: list[dict[str, Any]] = []
    live_dom_records_after: list[dict[str, Any]] = []

    async def emit_step(
        action_type: ActionType,
        description: str,
        status: str,
        *,
        step_index: Optional[int] = None,
        duration_ms: Optional[int] = None,
        capture_shot: bool = True,
        event_type: str = "step_update",
    ) -> dict[str, Any]:
        nonlocal step_counter, last_step_t
        now_t = time.perf_counter()
        if step_index is None:
            step_counter += 1
            step_index = step_counter
        if duration_ms is None:
            duration_ms = max(0, int((now_t - last_step_t) * 1000))
        last_step_t = now_t

        shot_path: Optional[str] = None
        shot_b64: Optional[str] = None
        if capture_shot and browser is not None:
            shot_path, shot_b64 = await capture_browser_screenshot(browser, task_id, step_index)
            if shot_path and shot_path not in screenshots:
                screenshots.append(shot_path)

        stored = db.upsert_step(
            task_id=task_id,
            step_index=step_index,
            action_type=action_type,
            description=description,
            status=status,
            screenshot_path=shot_path,
            duration_ms=duration_ms,
        )
        # Keep in-memory list synchronized by step_index
        existing_idx = next(
            (i for i, s in enumerate(recorded_steps) if s["step_index"] == step_index),
            None,
        )
        if existing_idx is None:
            recorded_steps.append(stored)
        else:
            recorded_steps[existing_idx] = stored

        await emit({"type": event_type, "step": {**stored, "screenshot_base64": shot_b64}})
        return stored

    async def approval_hook(description: str, action_type: str = "write") -> str:
        """Pause real browser execution until human approves or rejects."""
        nonlocal step_counter, approval_wait_ms_total, last_step_t
        step_counter += 1
        idx = step_counter
        classified = classify_action(description, action_type if action_type in ("write", "consequential") else "write")

        wait_t0 = time.perf_counter()
        db.update_task_status(task_id, "paused")
        await emit_step(
            action_type=classified,
            description=description,
            status="paused",
            step_index=idx,
            duration_ms=0,
            capture_shot=True,
            event_type="approval_required",
        )

        # Real async pause — Chromium and Agent state remain preserved
        decision_payload = await approval_queue.get()
        wait_ms = max(0, int((time.perf_counter() - wait_t0) * 1000))
        approval_wait_ms_total += wait_ms
        timings["approval_wait_ms"] = approval_wait_ms_total
        last_step_t = time.perf_counter()

        decision = decision_payload.get("decision", "reject")
        reason = (decision_payload.get("reason") or "").strip()

        approval_decisions.append(
            {
                "step_index": idx,
                "action_type": classified,
                "description": description,
                "decision": decision,
                "reason": reason or None,
                "wait_ms": wait_ms,
                "decided_at": db.utc_now_iso(),
            }
        )

        db.update_task_status(task_id, "running", approval_wait_ms=approval_wait_ms_total)
        if decision == "approve":
            await emit_step(
                action_type=classified,
                description=f"{description} (Approved after {wait_ms / 1000:.1f}s)",
                status="approved",
                step_index=idx,
                duration_ms=wait_ms,
                capture_shot=False,
                event_type="step_update",
            )
            return "APPROVED. Proceed to execute this action now, then verify the result on the page."

        suffix = f" Reason: {reason}" if reason else ""
        await emit_step(
            action_type=classified,
            description=f"{description} (Rejected.{suffix})",
            status="rejected",
            step_index=idx,
            duration_ms=wait_ms,
            capture_shot=False,
            event_type="step_update",
        )
        return (
            f"REJECTED by human reviewer.{suffix} "
            "DO NOT execute this action or submit the form. Stop the pending action safely, "
            "extract the current unmodified page records, and report the rejection in errors and summary."
        )

    async def finalize_task(
        status: str,
        summary: str,
        records: list[dict[str, Any]],
        verification: dict[str, Any],
    ) -> None:
        report_t0 = time.perf_counter()
        completed_at = db.utc_now_iso()
        total_ms = max(0, int((time.perf_counter() - task_t0) * 1000))
        execution_ms = max(0, total_ms - approval_wait_ms_total)
        timings["total_ms"] = total_ms
        timings["execution_ms"] = execution_ms
        timings["approval_wait_ms"] = approval_wait_ms_total
        if timings["api_calls"]:
            ok_calls = [c["duration_ms"] for c in timings["api_calls"] if c.get("ok")]
            timings["model_calls"] = len(ok_calls)
            timings["avg_api_call_ms"] = int(sum(ok_calls) / len(ok_calls)) if ok_calls else None
        elif timings["model_calls"] > 0:
            active_loop_ms = max(0, timings["agent_loop_ms"] - approval_wait_ms_total)
            timings["avg_api_call_ms"] = int(active_loop_ms / timings["model_calls"])
        else:
            timings["avg_api_call_ms"] = None
        timings["report_gen_ms"] = max(0, int((time.perf_counter() - report_t0) * 1000))

        report = TaskReport(
            task_id=task_id,
            instruction=instruction,
            status=status,
            model=model_name,
            summary=summary,
            records=records,
            actions_performed=[
                {
                    "step_index": s["step_index"],
                    "action_type": s["action_type"],
                    "description": s["description"],
                    "status": s["status"],
                    "duration_ms": s.get("duration_ms"),
                }
                for s in recorded_steps
            ],
            approval_decisions=approval_decisions,
            steps=recorded_steps,
            screenshots=screenshots,
            errors=errors,
            verification=verification,
            timings=timings,
            metadata={
                "model": model_name,
                "thinking_level": "low",
                "completed_at": completed_at,
                "records_before_count": len(live_dom_records_before),
                "records_after_count": len(live_dom_records_after),
            },
        )
        report_json = report.model_dump_json(indent=2)
        db.update_task_status(
            task_id,
            status,
            report_json=report_json,
            completed_at=completed_at,
            elapsed_ms=execution_ms,
            approval_wait_ms=approval_wait_ms_total,
            model_name=model_name,
        )

        if status == "failed":
            err_text = "; ".join(errors) if errors else summary
            await emit({"type": "task_failed", "error": err_text, "report": report_json})
        else:
            await emit({"type": "task_complete", "report": report_json, "status": status})

    if not api_key or api_key == "your_key_here":
        error_msg = (
            "GOOGLE_API_KEY is missing or still set to the placeholder value. "
            "Set a valid Gemini API key in backend/.env."
        )
        errors.append(error_msg)
        await emit_step("readonly", error_msg, "error", capture_shot=False)
        await finalize_task(
            "failed",
            error_msg,
            [],
            {"passed": False, "objectives": {"api_key_configured": False}},
        )
        return

    logger.info("Starting task %s with model=%s (reasoning=low)", task_id, model_name)

    try:
        from browser_use import Agent, Browser, ChatGoogle, Tools

        init_t0 = time.perf_counter()
        await emit_step(
            "readonly",
            f"Initialized agent with model={model_name} (reasoning=low, max_steps={AGENT_MAX_STEPS}, timeout={int(AGENT_TIMEOUT_SECONDS)}s)",
            "done",
            capture_shot=False,
        )

        tools = Tools()

        @tools.action(
            description=(
                "Record a meaningful browser action in the live Z-Operator timeline. "
                "action_type: readonly (navigate/inspect/extract), write (fill/type/select/submit), "
                "or consequential (delete/purchase/send/confirm)."
            )
        )
        async def record_step(action_type: str, description: str, status: str = "done") -> str:
            nonlocal live_dom_records_before
            classified = classify_action(description, action_type)
            final_status = (
                status
                if status in ("pending", "approved", "rejected", "done", "error", "paused")
                else "done"
            )
            await emit_step(classified, description, final_status, capture_shot=True)
            if not live_dom_records_before and classified == "readonly" and "extract" in description.lower():
                live_dom_records_before = await read_dom_table_records(browser)
            return f"Recorded step ({classified}): {description}"

        @tools.action(
            description=(
                "Request mandatory human approval BEFORE submitting a form or executing any "
                "write/consequential action (submit, delete, pay, confirm, send). "
                "action_type should be 'write' or 'consequential'."
            )
        )
        async def request_human_approval(description: str, action_type: str = "write") -> str:
            return await approval_hook(description, action_type=action_type)

        llm = ChatGoogle(model=model_name, api_key=api_key)
        browser = Browser(kind="chromium", headless=True, keep_alive=True)

        agent = Agent(
            task=instruction,
            llm=llm,
            browser=browser,
            tools=tools,
            output_model_schema=AgentOutput,
            extend_system_message=_build_system_extension(DEMO_URL),
            reasoning="low",
            judge=False,
        )
        # Instrument individual model request durations (never logs API keys or secrets)
        agent._build()
        orig_request = agent._model.request

        async def _timed_model_request(*args: Any, **kwargs: Any) -> Any:
            call_idx = len(timings["api_calls"]) + 1
            ct0 = time.perf_counter()
            logger.info("Task %s model call #%d start (model=%s)", task_id, call_idx, model_name)
            try:
                resp = await orig_request(*args, **kwargs)
                dur_ms = max(0, int((time.perf_counter() - ct0) * 1000))
                model_ver = getattr(resp, "model_name", None)
                timings["api_calls"].append(
                    {"call": call_idx, "duration_ms": dur_ms, "model_version": model_ver, "ok": True}
                )
                logger.info(
                    "Task %s model call #%d ok in %dms (model_version=%s)",
                    task_id,
                    call_idx,
                    dur_ms,
                    model_ver,
                )
                return resp
            except Exception as exc:
                dur_ms = max(0, int((time.perf_counter() - ct0) * 1000))
                timings["api_calls"].append(
                    {"call": call_idx, "duration_ms": dur_ms, "ok": False, "error": type(exc).__name__}
                )
                logger.warning(
                    "Task %s model call #%d failed in %dms (%s)",
                    task_id,
                    call_idx,
                    dur_ms,
                    type(exc).__name__,
                )
                raise

        agent._model.request = _timed_model_request
        timings["agent_init_ms"] = max(0, int((time.perf_counter() - init_t0) * 1000))

        # Start Chromium separately so we can measure real browser startup time
        b_t0 = time.perf_counter()
        await browser.start()
        timings["browser_start_ms"] = max(0, int((time.perf_counter() - b_t0) * 1000))
        logger.info("Task %s browser started in %dms", task_id, timings["browser_start_ms"])

        # Execute browser-use autonomous loop with bounded steps and timeout
        loop_t0 = time.perf_counter()
        result = await agent.run(max_steps=AGENT_MAX_STEPS, timeout=AGENT_TIMEOUT_SECONDS)
        timings["agent_loop_ms"] = max(0, int((time.perf_counter() - loop_t0) * 1000))

        result_status = getattr(result, "status", "error")
        result_error = getattr(result, "error", None)
        result_steps = int(getattr(result, "steps", 0) or 0)
        timings["model_calls"] = result_steps

        if result_error:
            errors.append(str(result_error))

        # Inspect real live DOM BEFORE shutting down browser
        ver_t0 = time.perf_counter()
        live_dom_records_after = await read_dom_table_records(browser)
        # Capture final verification screenshot while tab is still alive
        await emit_step(
            "readonly",
            f"Captured final page state ({len(live_dom_records_after)} table records visible).",
            "done" if result_status == "completed" else "error",
            capture_shot=True,
        )

        # Extract agent's structured output
        agent_records: list[dict[str, Any]] = []
        agent_summary = ""
        structured = getattr(result, "structured_output", None)
        if structured is not None:
            data = structured.model_dump() if hasattr(structured, "model_dump") else structured
            if isinstance(data, dict):
                agent_summary = str(data.get("summary") or "").strip()
                if isinstance(data.get("records"), list):
                    agent_records = data["records"]
                if isinstance(data.get("errors"), list):
                    for err in data["errors"]:
                        if err and str(err) not in errors:
                            errors.append(str(err))
        else:
            raw_text = (getattr(result, "text", "") or "").strip()
            if raw_text:
                try:
                    parsed = json.loads(raw_text)
                    if isinstance(parsed, dict):
                        agent_summary = str(parsed.get("summary") or "").strip()
                        if isinstance(parsed.get("records"), list):
                            agent_records = parsed["records"]
                except Exception:
                    agent_summary = raw_text

        # Prefer real DOM-verified records when available, never fabricate records
        final_records = live_dom_records_after if live_dom_records_after else agent_records

        # Objective verification
        obj = _parse_instruction_objectives(instruction)
        checks: dict[str, bool] = {}
        details: dict[str, Any] = {}

        if result_status != "completed":
            checks["agent_finished_cleanly"] = False
            details["agent_status"] = result_status
        else:
            checks["agent_finished_cleanly"] = True

        if obj["wants_extract"]:
            has_records = len(final_records) > 0
            checks["records_extracted"] = has_records
            details["extracted_count"] = len(final_records)
            if has_records:
                checks["expected_fields_present"] = _record_has_expected_fields(final_records)
            else:
                checks["expected_fields_present"] = False

        rejected = any(d["decision"] == "reject" for d in approval_decisions)
        approved = any(d["decision"] == "approve" for d in approval_decisions)

        if obj["wants_submit"]:
            if obj["wants_approval"]:
                checks["approval_requested"] = len(approval_decisions) > 0
            if obj["expected_email"]:
                found = _find_record_by_email(final_records, obj["expected_email"])
                if rejected:
                    checks["rejected_write_blocked"] = found is None
                    details["rejected_action_not_executed"] = found is None
                else:
                    checks["submitted_record_verified"] = found is not None
                    details["verified_record"] = found
            elif approved:
                checks["submission_attempted_after_approval"] = True

        timings["verification_ms"] = max(0, int((time.perf_counter() - ver_t0) * 1000))

        passed_all = bool(checks) and all(checks.values())
        any_passed = any(v for k, v in checks.items() if k != "agent_finished_cleanly")

        if result_status == "error" and not any_passed:
            final_status = "failed"
        elif rejected and checks.get("rejected_write_blocked", False):
            # Safe rejection succeeded cleanly; mark partial since write was intentionally declined
            final_status = "partial"
            if not agent_summary:
                agent_summary = "Pending write action was rejected by human reviewer and safely not executed."
        elif passed_all:
            final_status = "completed"
        elif any_passed:
            final_status = "partial"
            failed_checks = [k for k, v in checks.items() if not v]
            errors.append(f"Incomplete verification checks: {', '.join(failed_checks)}")
        else:
            final_status = "failed"
            failed_checks = [k for k, v in checks.items() if not v]
            if failed_checks:
                errors.append(f"Verification failed: {', '.join(failed_checks)}")

        if not agent_summary:
            agent_summary = (
                f"Task finished with status '{final_status}'. "
                f"Extracted {len(final_records)} verified record(s)."
            )

        await finalize_task(
            final_status,
            agent_summary,
            final_records,
            {
                "passed": passed_all,
                "checks": checks,
                "details": details,
                "agent_status": result_status,
                "agent_success_flag": getattr(result, "success", None),
            },
        )

    except asyncio.CancelledError:
        errors.append("Task was cancelled.")
        await finalize_task(
            "failed",
            "Task was cancelled.",
            live_dom_records_after,
            {"passed": False, "checks": {"cancelled": False}},
        )
        raise
    except Exception as exc:
        logger.exception("Agent task %s failed", task_id)
        error_msg = str(exc) or exc.__class__.__name__
        errors.append(error_msg)
        await emit_step("readonly", f"Agent error: {error_msg}", "error", capture_shot=False)
        await finalize_task(
            "failed",
            error_msg,
            live_dom_records_after,
            {"passed": False, "checks": {"exception": False}},
        )
    finally:
        if browser is not None:
            try:
                await browser.stop()
            except Exception as exc:
                logger.debug("Browser stop error for task %s: %s", task_id, exc)
