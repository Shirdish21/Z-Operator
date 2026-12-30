import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  enqueueLocalScreenshotForSync,
  getEffectiveQueueState,
  isOwnerQuotaPaused,
  processOwnerScreenshotQueue,
} from "../server/screenshotSyncQueue.ts";
import type { FirestoreUploadResult } from "../server/firestoreScreenshots.ts";
import * as store from "../server/store.ts";

function makeUniqueUser(prefix: string): string {
  const id = `usr-${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  const now = store.utcNowIso();
  store.saveUser({
    id,
    email: `${id}@example.test`,
    display_name: "Integration User",
    password_hash: "test-hash",
    password_salt: "test-salt",
    email_verified: true,
    firebase_uid: `fb-${id}`,
    created_at: now,
    updated_at: now,
  });
  return id;
}

function makeTask(ownerId: string, status: store.TaskStatus = "running"): string {
  const id = `task-${crypto.randomUUID().slice(0, 8)}`;
  store.createTask({
    id,
    ownerId,
    instruction: "Integration test task",
    targetUrl: "https://example.com",
    maxSteps: 10,
    modelName: "gemini-2.5-flash",
  });
  store.updateTask(id, { status }, true);
  return id;
}

function makeShot(label: string): Buffer {
  return Buffer.concat([Buffer.from(`PNG:${label}:`), crypto.createHash("sha256").update(label).digest()]);
}

async function runTests() {
  const fbAuth = { idToken: "int-token", firebaseUid: "int-fb-uid" };

  // 1. Quota exhausted while instruction submitted -> instruction persists & executes cleanly
  {
    const owner = makeUniqueUser("int-1");
    const taskId = makeTask(owner, "running");
    store.setScreenshotSyncState(owner, {
      paused: true,
      errorCategory: "daily_quota_exhausted",
      pauseReason: store.QUOTA_PAUSED_BANNER_MESSAGE,
      pausedAt: store.utcNowIso(),
      resumeAfter: new Date(Date.now() + 3600_000).toISOString(),
      lastError: "Daily write quota exceeded",
    });

    const shot = enqueueLocalScreenshotForSync({
      ownerId: owner,
      taskId,
      filename: "step_1.png",
      buffer: makeShot("quota-int-1"),
      mimeType: "image/png",
      stepIndex: 1,
      createdAtIso: store.utcNowIso(),
      fbAuth,
    });
    assert.equal(shot.cloudStatus, "quota_exceeded");
    assert.equal(shot.queued, false);

    const inst = store.appendAdditionalInstruction(taskId, owner, "Continue with summary", {
      status: "queued",
      clientRequestId: "int-req-1",
    })!;
    assert.equal(inst.item.status, "queued");
    store.updateAdditionalInstructionStatus(taskId, owner, inst.item.id, "applied", "Applied cleanly");
    assert.equal(store.listTaskInstructions(taskId, owner)[0].status, "applied");
    assert.ok(store.getTaskScreenshot(taskId, "step_1.png")?.data.equals(makeShot("quota-int-1")));
    console.log("PASS 1/5: Quota exhaustion never blocks instruction reception or application");
  }

  // 2. Screenshot upload failure while agent running never throws or disrupts task status
  {
    const owner = makeUniqueUser("int-2");
    const taskId = makeTask(owner, "running");
    const b = makeShot("fail-nonfatal");
    store.saveTaskScreenshot(taskId, "step_1.png", b, "image/png", {
      stepIndex: 1,
      sha256: store.computeBufferSha256(b),
      cloudStatus: "pending",
    });
    const res = await processOwnerScreenshotQueue({
      ownerId: owner,
      fbAuth,
      uploadFn: async (): Promise<FirestoreUploadResult> => {
        throw new Error("Simulated Firestore socket reset");
      },
    });
    assert.equal(res.failed, 1);
    assert.equal(store.getTask(taskId)?.status, "running", "Task status must remain running");
    assert.equal(store.getTaskScreenshot(taskId, "step_1.png")?.error_category, "network_transient");
    console.log("PASS 2/5: Screenshot upload failure is isolated from running task");
  }

  // 3. Instruction submitted while screenshot sync is pending
  {
    const owner = makeUniqueUser("int-3");
    const taskId = makeTask(owner, "running");
    const b = makeShot("pending-shot");
    store.saveTaskScreenshot(taskId, "step_1.png", b, "image/png", {
      stepIndex: 1,
      sha256: store.computeBufferSha256(b),
      cloudStatus: "pending",
    });
    const inst = store.appendAdditionalInstruction(taskId, owner, "Add price comparison table", {
      status: "queued",
    })!;
    assert.equal(store.getTaskScreenshot(taskId, "step_1.png")?.cloud_status, "pending");
    assert.equal(inst.item.status, "queued");
    console.log("PASS 3/5: Instruction queuing works seamlessly while screenshots are pending");
  }

  // 4. Simultaneous screenshot capture + rapid instruction processing
  {
    const owner = makeUniqueUser("int-4");
    const taskId = makeTask(owner, "running");
    const ops = await Promise.all([
      Promise.resolve().then(() =>
        enqueueLocalScreenshotForSync({
          ownerId: owner,
          taskId,
          filename: "step_1.png",
          buffer: makeShot("sim-1"),
          mimeType: "image/png",
          stepIndex: 1,
          createdAtIso: store.utcNowIso(),
          fbAuth: null,
        })
      ),
      Promise.resolve().then(() =>
        enqueueLocalScreenshotForSync({
          ownerId: owner,
          taskId,
          filename: "step_2.png",
          buffer: makeShot("sim-2"),
          mimeType: "image/png",
          stepIndex: 2,
          createdAtIso: store.utcNowIso(),
          fbAuth: null,
        })
      ),
      Promise.resolve().then(() =>
        store.appendAdditionalInstruction(taskId, owner, "Instruction A", {
          status: "queued",
          clientRequestId: "sim-a",
        })
      ),
      Promise.resolve().then(() =>
        store.appendAdditionalInstruction(taskId, owner, "Instruction B", {
          status: "queued",
          clientRequestId: "sim-b",
        })
      ),
    ]);
    assert.ok(ops[0] && ops[1] && ops[2] && ops[3]);
    assert.equal(store.listTaskScreenshotsForTask(taskId).length, 2);
    assert.equal(store.listTaskInstructions(taskId, owner).length, 2);
    console.log("PASS 4/5: Simultaneous screenshot enrollment & instruction persistence succeed");
  }

  // 5. Simulated restart with both pending screenshots (uploading) and pending instructions
  {
    const owner = makeUniqueUser("int-5");
    const taskId = makeTask(owner, "paused");
    const b = makeShot("restart-both");
    store.saveTaskScreenshot(taskId, "step_1.png", b, "image/png", {
      stepIndex: 1,
      sha256: store.computeBufferSha256(b),
      cloudStatus: "uploading",
    });
    store.appendAdditionalInstruction(taskId, owner, "Finish after restart", {
      status: "queued",
      clientRequestId: "both-restart-1",
    });

    const recovered = store.resetStuckUploadingScreenshots();
    assert.ok(recovered >= 1);
    assert.equal(store.getTaskScreenshot(taskId, "step_1.png")?.cloud_status, "pending");
    assert.equal(store.listTaskInstructions(taskId, owner)[0].status, "queued");
    assert.equal(isOwnerQuotaPaused(owner), false);
    assert.equal(getEffectiveQueueState(owner).paused, false);
    console.log("PASS 5/5: Restart recovery preserves & restores both pending screenshots and instructions");
  }

  console.log("\nALL 5 INTEGRATION TESTS PASSED.");
}

runTests().catch((err) => {
  console.error("TEST FAILURE:", err);
  process.exit(1);
});
