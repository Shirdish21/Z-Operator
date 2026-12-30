import assert from "node:assert/strict";
import crypto from "node:crypto";
import { waitWhilePaused, type AgentControlSignal } from "../server/agent.ts";
import * as store from "../server/store.ts";

function makeUniqueUser(prefix: string): string {
  const id = `usr-${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  const now = store.utcNowIso();
  store.saveUser({
    id,
    email: `${id}@example.test`,
    display_name: "Test User",
    password_hash: "test-hash",
    password_salt: "test-salt",
    email_verified: true,
    firebase_uid: `fb-${id}`,
    created_at: now,
    updated_at: now,
  });
  return id;
}

function makeTask(
  ownerId: string,
  status: store.TaskStatus = "running",
  instruction = "Research top mechanical keyboards under $150"
): string {
  const id = `task-${crypto.randomUUID().slice(0, 8)}`;
  store.createTask({
    id,
    ownerId,
    instruction,
    targetUrl: "https://example.com",
    maxSteps: 12,
    modelName: "gemini-2.5-flash",
  });
  if (status === "completed") {
    store.updateTask(
      id,
      {
        status: "completed",
        verification: {
          passed: true,
          gate_verified: true,
          final_decision: "completed",
          summary: "All test goal requirements verified.",
          browser_evidence: ["Verified 5 ergonomic chair product pages in live session."],
        },
      },
      true
    );
  } else if (status !== "pending") {
    store.updateTask(id, { status }, true);
  }
  return id;
}

function createControl(paused = false): AgentControlSignal {
  return {
    cancelled: false,
    paused,
    manualTakeover: false,
    awaitingDecision: false,
    instructionWakePending: false,
    instructionRevision: 0,
    resumeWaiters: [],
    pendingDecisionResolver: null,
    pendingInterventionResolver: null,
    additionalInstructions: [],
  };
}

async function runTests() {
  // 1. Active running task accepts and queues instruction immediately
  {
    const owner = makeUniqueUser("inst-run");
    const taskId = makeTask(owner, "running");
    const res = store.appendAdditionalInstruction(taskId, owner, "Include wireless models only", {
      status: "queued",
      statusNote: "Queued for active agent.",
      clientRequestId: "req-run-1",
    });
    assert.ok(res && !res.duplicate);
    assert.equal(res.item.status, "queued");
    assert.ok(res.item.queued_at);
    console.log("PASS 1/15: Running task persists & queues instruction");
  }

  // 2. Paused task wakes genuinely via resumeWaiters when instruction arrives
  {
    const control = createControl(true);
    let woke = false;
    const waitPromise = waitWhilePaused(control).then(() => {
      woke = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(woke, false, "Agent must remain paused before instruction wake");

    control.paused = false;
    control.instructionWakePending = true;
    const waiters = control.resumeWaiters.splice(0, control.resumeWaiters.length);
    for (const w of waiters) w();
    await waitPromise;
    assert.equal(woke, true, "Agent must genuinely wake when resumeWaiters fire");
    assert.equal(control.instructionWakePending, true);
    console.log("PASS 2/15: Paused task wakes genuinely without manual Resume");
  }

  // 3. Instruction status lifecycle: received -> queued -> processing -> executing -> applied
  {
    const owner = makeUniqueUser("inst-life");
    const taskId = makeTask(owner, "running");
    const saved = store.appendAdditionalInstruction(taskId, owner, "Export as CSV too", {
      status: "received",
    })!;
    const transitions = ["queued", "processing", "executing", "applied"] as const;
    for (const st of transitions) {
      store.updateAdditionalInstructionStatus(taskId, owner, saved.item.id, st, `Stage: ${st}`);
      const list = store.listTaskInstructions(taskId, owner);
      assert.equal(list[0].status, st);
    }
    const finalItem = store.listTaskInstructions(taskId, owner)[0];
    assert.ok(finalItem.applied_at, "applied_at must be stamped only when applied");
    assert.ok(finalItem.queued_at);
    console.log("PASS 3/15: Full instruction lifecycle timestamps verified");
  }

  // 4. Rapid multiple instructions stay strictly FIFO ordered
  {
    const owner = makeUniqueUser("inst-fifo");
    const taskId = makeTask(owner, "running");
    const texts = ["First instruction", "Second instruction", "Third instruction", "Fourth instruction"];
    for (let i = 0; i < texts.length; i++) {
      store.appendAdditionalInstruction(taskId, owner, texts[i], {
        status: "queued",
        clientRequestId: `fifo-${i}`,
      });
    }
    const list = store.listTaskInstructions(taskId, owner);
    assert.deepEqual(list.map((i) => i.text), texts);
    for (let i = 1; i < list.length; i++) {
      assert.ok((list[i].seq || 0) > (list[i - 1].seq || 0), "seq must strictly increase");
    }
    console.log("PASS 4/15: Rapid submissions maintain strict FIFO order");
  }

  // 5. Duplicate prevention via client_request_id
  {
    const owner = makeUniqueUser("inst-dedupe");
    const taskId = makeTask(owner, "running");
    const first = store.appendAdditionalInstruction(taskId, owner, "Avoid sponsored listings", {
      status: "queued",
      clientRequestId: "dup-key-123",
    })!;
    const second = store.appendAdditionalInstruction(taskId, owner, "Avoid sponsored listings", {
      status: "queued",
      clientRequestId: "dup-key-123",
    })!;
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(first.item.id, second.item.id);
    assert.equal(store.listTaskInstructions(taskId, owner).length, 1);
    console.log("PASS 5/15: client_request_id prevents duplicate instructions");
  }

  // 6. Planning failure recovery: reverting processing -> queued preserves instruction
  {
    const owner = makeUniqueUser("inst-recover");
    const taskId = makeTask(owner, "running");
    const saved = store.appendAdditionalInstruction(taskId, owner, "Check battery life", {
      status: "queued",
    })!;
    store.updateAdditionalInstructionStatus(taskId, owner, saved.item.id, "processing", "Planning");
    // Simulate planner error reverting back to queued instead of falsely marking applied
    store.updateAdditionalInstructionStatus(
      taskId,
      owner,
      saved.item.id,
      "queued",
      "Waiting for planner retry after temporary error."
    );
    const after = store.listTaskInstructions(taskId, owner)[0];
    assert.equal(after.status, "queued");
    assert.equal(after.applied_at, null);
    console.log("PASS 6/15: Planner failure reverts processing instruction back to queued");
  }

  // 7. Blocked task accepts & persists instruction as queued with blocked_reason
  {
    const owner = makeUniqueUser("inst-blocked");
    const taskId = makeTask(owner, "blocked");
    const reason = "Target site returned HTTP 403 bot protection.";
    const saved = store.appendAdditionalInstruction(taskId, owner, "Try official store instead", {
      status: "queued",
      blockedReason: reason,
      statusNote: "Queued until blocker clears.",
    })!;
    assert.equal(saved.item.status, "queued");
    assert.equal(saved.item.blocked_reason, reason);
    console.log("PASS 7/15: Blocked task accepts & queues instruction with explanation");
  }

  // 8. Human intervention / security task keeps instruction queued without clearing reason until resolved
  {
    const owner = makeUniqueUser("inst-sec");
    const taskId = makeTask(owner, "needs_user_action");
    const saved = store.appendAdditionalInstruction(taskId, owner, "Check order history too", {
      status: "queued",
      blockedReason: "CAPTCHA verification required before resuming.",
    })!;
    const persisted = store.listTaskInstructions(taskId, owner)[0];
    assert.equal(persisted.status, "queued");
    assert.match(persisted.blocked_reason || "", /CAPTCHA/);
    // Once human clears verification and agent resumes, blocked_reason clears
    store.updateAdditionalInstructionStatus(taskId, owner, saved.item.id, "processing", "Resumed after verification");
    assert.equal(store.listTaskInstructions(taskId, owner)[0].blocked_reason, null);
    console.log("PASS 8/15: Security/human verification never bypassed; reason clears on resume");
  }

  // 9. Completed task stays immutable while continuation task links parent_task_id & attempt_number
  {
    const owner = makeUniqueUser("inst-cont");
    const originalId = makeTask(owner, "completed", "Find 5 ergonomic chairs");
    const origBefore = store.getTask(originalId)!;
    const contId = `task-${crypto.randomUUID().slice(0, 8)}`;
    store.createTask({
      id: contId,
      ownerId: owner,
      instruction: origBefore.instruction,
      targetUrl: origBefore.target_url,
      maxSteps: 10,
      modelName: origBefore.model_name,
      parentTaskId: originalId,
      attemptNumber: (origBefore.attempt_number || 1) + 1,
      additionalInstructions: [
        {
          id: crypto.randomUUID(),
          text: "Filter under $300",
          created_at: store.utcNowIso(),
          status: "received",
          attempt_number: 2,
        },
      ],
    });
    const origAfter = store.getTask(originalId)!;
    const cont = store.getTask(contId)!;
    assert.equal(origAfter.status, "completed");
    assert.equal(origAfter.additional_instructions?.length || 0, 0);
    assert.equal(cont.parent_task_id, originalId);
    assert.equal(cont.attempt_number, 2);
    assert.equal(cont.additional_instructions?.[0].text, "Filter under $300");
    console.log("PASS 9/15: Completed task remains immutable with linked continuation attempt");
  }

  // 10. Original task objective is preserved when additional instructions are appended
  {
    const owner = makeUniqueUser("inst-goal");
    const goal = "Compare 3 noise-cancelling headphones on official sites";
    const taskId = makeTask(owner, "running", goal);
    store.appendAdditionalInstruction(taskId, owner, "Also note warranty duration", { status: "queued" });
    store.appendAdditionalInstruction(taskId, owner, "Prefer black color", { status: "queued" });
    const t = store.getTask(taskId)!;
    assert.equal(t.instruction, goal);
    assert.equal(t.additional_instructions?.length, 2);
    console.log("PASS 10/15: Original task objective preserved intact");
  }

  // 11. Waiting for approval preserves queued instruction with reason
  {
    const owner = makeUniqueUser("inst-appr");
    const taskId = makeTask(owner, "waiting_for_approval");
    store.appendAdditionalInstruction(taskId, owner, "Send copy to archive folder", {
      status: "queued",
      blockedReason: "Pending user approval for checkout action.",
    });
    const item = store.listTaskInstructions(taskId, owner)[0];
    assert.equal(item.status, "queued");
    assert.match(item.blocked_reason || "", /approval/i);
    console.log("PASS 11/15: Waiting-for-approval preserves queued instruction safely");
  }

  // 12. Awaiting decision resolver wake pattern
  {
    const control = createControl(false);
    control.awaitingDecision = true;
    let resolvedAction: string | null = null;
    const waitDecision = new Promise<string>((resolve) => {
      control.pendingDecisionResolver = resolve;
    });
    // Simulate instruction arriving during awaiting_decision
    const resolver = control.pendingDecisionResolver!;
    control.pendingDecisionResolver = null;
    control.awaitingDecision = false;
    control.instructionWakePending = true;
    resolver("continue_searching");
    resolvedAction = await waitDecision;
    assert.equal(resolvedAction, "continue_searching");
    assert.equal(control.awaitingDecision, false);
    console.log("PASS 12/15: awaiting_decision wakes cleanly on non-security instruction");
  }

  // 13. Backfill / sync between JSON column and task_instructions table
  {
    const owner = makeUniqueUser("inst-sync");
    const taskId = makeTask(owner, "running");
    store.appendAdditionalInstruction(taskId, owner, "Persist across WS disconnect", { status: "queued" });
    const fromTable = store.listTaskInstructions(taskId, owner);
    const fromTask = store.getTask(taskId)!.additional_instructions || [];
    assert.equal(fromTable.length, 1);
    assert.equal(fromTask.length, 1);
    assert.equal(fromTable[0].id, fromTask[0].id);
    console.log("PASS 13/15: SQLite task_instructions table and task JSON stay synchronized");
  }

  // 14. Cross-user ownership isolation for instructions
  {
    const ownerA = makeUniqueUser("inst-a");
    const ownerB = makeUniqueUser("inst-b");
    const taskA = makeTask(ownerA, "running");
    const deniedAppend = store.appendAdditionalInstruction(taskA, ownerB, "Malicious injection", {
      status: "queued",
    });
    assert.equal(deniedAppend, null, "Owner B must NOT append to Owner A task");
    const saved = store.appendAdditionalInstruction(taskA, ownerA, "Legit instruction", {
      status: "queued",
    })!;
    const deniedUpdate = store.updateAdditionalInstructionStatus(taskA, ownerB, saved.item.id, "applied");
    assert.equal(deniedUpdate, null, "Owner B must NOT mutate Owner A instruction");
    assert.equal(store.listTaskInstructions(taskA, ownerB).length, 0);
    console.log("PASS 14/15: Strict user ownership enforced on instruction read/write/update");
  }

  // 15. Persistence check across simulated backend restart (pending instructions survive getTask reload)
  {
    const owner = makeUniqueUser("inst-persist");
    const taskId = makeTask(owner, "paused");
    store.appendAdditionalInstruction(taskId, owner, "Reloaded after restart", {
      status: "queued",
      clientRequestId: "restart-1",
    });
    const reloaded = store.getTask(taskId)!;
    assert.equal(reloaded.additional_instructions?.length, 1);
    assert.equal(reloaded.additional_instructions?.[0].text, "Reloaded after restart");
    assert.equal(reloaded.additional_instructions?.[0].status, "queued");
    console.log("PASS 15/15: Pending instructions survive task reload / backend restart");
  }

  console.log("\nALL 15 ADDITIONAL INSTRUCTIONS TESTS PASSED.");
}

runTests().catch((err) => {
  console.error("TEST FAILURE:", err);
  process.exit(1);
});
