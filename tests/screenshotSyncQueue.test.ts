import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  classifyFirestoreError,
  computeNextPacificMidnightIso,
  type FirestoreUploadResult,
} from "../server/firestoreScreenshots.ts";
import {
  computeRetryBackoffMs,
  enqueueLocalScreenshotForSync,
  getEffectiveQueueState,
  isOwnerQuotaPaused,
  processOwnerScreenshotQueue,
} from "../server/screenshotSyncQueue.ts";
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

function makeTask(ownerId: string, instruction = "Test screenshot sync task"): string {
  const id = `task-${crypto.randomUUID().slice(0, 8)}`;
  store.createTask({
    id,
    ownerId,
    instruction,
    targetUrl: "https://example.com",
    maxSteps: 10,
    modelName: "gemini-2.5-flash",
  });
  return id;
}

function makePngBuffer(label: string, sizeBytes = 2048): Buffer {
  const base = Buffer.from(`PNG_HEADER:${label}:`);
  const fill = crypto.createHash("sha256").update(label).digest();
  const out = Buffer.alloc(sizeBytes);
  base.copy(out, 0);
  for (let i = base.length; i < sizeBytes; i++) {
    out[i] = fill[i % fill.length];
  }
  return out;
}

async function runTests() {
  const fbAuth = { idToken: "test-token", firebaseUid: "fb-uid-test" };

  // 1. Error classification distinguishes daily_quota_exhausted vs rate_limited vs auth/permission/network
  {
    const daily = classifyFirestoreError(
      429,
      JSON.stringify({
        error: {
          status: "RESOURCE_EXHAUSTED",
          message: "Free daily write units per project (free tier database) quota exceeded.",
        },
      })
    );
    assert.equal(daily.category, "daily_quota_exhausted");
    assert.equal(daily.kind, "quota_exceeded");

    const rate = classifyFirestoreError(
      429,
      JSON.stringify({
        error: { status: "RESOURCE_EXHAUSTED", message: "Too many requests per second. Retry shortly." },
      })
    );
    assert.equal(rate.category, "rate_limited");

    const perm = classifyFirestoreError(
      403,
      JSON.stringify({ error: { status: "PERMISSION_DENIED", message: "Missing or insufficient permissions." } })
    );
    assert.equal(perm.category, "permission_denied");

    const auth = classifyFirestoreError(
      401,
      JSON.stringify({ error: { status: "UNAUTHENTICATED", message: "Invalid token." } })
    );
    assert.equal(auth.category, "auth_error");

    const net = classifyFirestoreError(503, "Service Unavailable");
    assert.equal(net.category, "network_transient");

    const nextReset = Date.parse(computeNextPacificMidnightIso());
    assert.ok(nextReset > Date.now(), "Pacific midnight reset must be in the future");
    console.log("PASS 1/10: Accurate Firestore error classification & Pacific reset calculation");
  }

  // 2. Normal sync succeeds and records verified SHA-256 + chunk count
  {
    const owner = makeUniqueUser("shot-normal");
    const taskId = makeTask(owner);
    const buf = makePngBuffer("normal-shot", 4096);
    const expectedSha = store.computeBufferSha256(buf);
    store.saveTaskScreenshot(taskId, "step_1.png", buf, "image/png", {
      stepIndex: 1,
      sha256: expectedSha,
      cloudStatus: "pending",
    });

    const res = await processOwnerScreenshotQueue({
      ownerId: owner,
      fbAuth,
      uploadFn: async (params): Promise<FirestoreUploadResult> => ({
        ok: true,
        screenshotId: params.filename,
        chunkCount: 1,
        uploadedChunks: 1,
        sha256: store.computeBufferSha256(params.buffer),
        verified: true,
      }),
    });
    assert.equal(res.migrated, 1);
    assert.equal(res.failed, 0);
    const stored = store.getTaskScreenshot(taskId, "step_1.png");
    assert.equal(stored?.cloud_status, "synced");
    assert.equal(stored?.sha256, expectedSha);
    assert.ok(stored?.verified_at);
    console.log("PASS 2/10: Normal screenshot sync marks synced & verified");
  }

  // 3. Daily quota exhaustion halts immediately on first failure, stops retries, preserves local bytes
  {
    const owner = makeUniqueUser("shot-quota");
    const taskId = makeTask(owner);
    for (let i = 1; i <= 4; i++) {
      const b = makePngBuffer(`quota-${i}`);
      store.saveTaskScreenshot(taskId, `step_${i}.png`, b, "image/png", {
        stepIndex: i,
        sha256: store.computeBufferSha256(b),
        cloudStatus: "pending",
      });
    }

    let uploadCalls = 0;
    const firstRun = await processOwnerScreenshotQueue({
      ownerId: owner,
      fbAuth,
      uploadFn: async (params): Promise<FirestoreUploadResult> => {
        uploadCalls++;
        return {
          ok: false,
          screenshotId: params.filename,
          chunkCount: 0,
          uploadedChunks: 0,
          sha256: store.computeBufferSha256(params.buffer),
          errorKind: "quota_exceeded",
          errorCategory: "daily_quota_exhausted",
          errorMessage: "Free daily write units per project (free tier database) quota exceeded.",
          quotaResetAt: new Date(Date.now() + 3600_000).toISOString(),
        };
      },
    });
    assert.equal(uploadCalls, 1, "Must halt immediately without trying remaining 3 screenshots");
    assert.equal(firstRun.blocked_by_quota, true);
    assert.equal(firstRun.paused, true);
    assert.equal(firstRun.halted_reason, store.QUOTA_PAUSED_BANNER_MESSAGE);
    assert.equal(isOwnerQuotaPaused(owner), true);

    // Subsequent normal run makes ZERO Firestore calls
    const secondRun = await processOwnerScreenshotQueue({
      ownerId: owner,
      fbAuth,
      uploadFn: async () => {
        uploadCalls++;
        throw new Error("Should never be called while paused!");
      },
    });
    assert.equal(uploadCalls, 1, "Paused queue must make zero retry calls");
    assert.equal(secondRun.blocked_by_quota, true);

    // Local bytes are 100% preserved
    for (let i = 1; i <= 4; i++) {
      const saved = store.getTaskScreenshot(taskId, `step_${i}.png`);
      assert.ok(saved && saved.data.equals(makePngBuffer(`quota-${i}`)));
    }
    console.log("PASS 3/10: Daily quota exhaustion halts immediately, blocks futile retries & preserves local cache");
  }

  // 4. Temporary network error uses exponential backoff with jitter & keeps pending/failed state
  {
    const owner = makeUniqueUser("shot-net");
    const taskId = makeTask(owner);
    const b = makePngBuffer("net-1");
    store.saveTaskScreenshot(taskId, "step_1.png", b, "image/png", {
      stepIndex: 1,
      sha256: store.computeBufferSha256(b),
      cloudStatus: "pending",
    });

    const backoff0 = computeRetryBackoffMs(0, "network_transient");
    const backoff3 = computeRetryBackoffMs(3, "network_transient");
    assert.ok(backoff3 > backoff0, "Exponential backoff must increase with retryCount");

    let calls = 0;
    const res1 = await processOwnerScreenshotQueue({
      ownerId: owner,
      fbAuth,
      uploadFn: async (params): Promise<FirestoreUploadResult> => {
        calls++;
        return {
          ok: false,
          screenshotId: params.filename,
          chunkCount: 0,
          uploadedChunks: 0,
          sha256: store.computeBufferSha256(params.buffer),
          errorKind: "transient",
          errorCategory: "network_transient",
          errorMessage: "Socket hang up",
        };
      },
    });
    assert.equal(calls, 1);
    assert.equal(res1.failed, 1);
    assert.equal(isOwnerQuotaPaused(owner), false, "Transient network error must NOT pause owner for daily quota");
    const meta = store.getTaskScreenshot(taskId, "step_1.png");
    assert.equal(meta?.error_category, "network_transient");
    assert.ok(meta?.next_retry_at && Date.parse(meta.next_retry_at) > Date.now());

    // Immediate retry should be deferred by backoff
    const res2 = await processOwnerScreenshotQueue({
      ownerId: owner,
      fbAuth,
      uploadFn: async () => {
        calls++;
        throw new Error("Should be deferred by backoff!");
      },
    });
    assert.equal(calls, 1);
    assert.equal(res2.deferred_backoff, 1);
    console.log("PASS 4/10: Transient network failure applies exponential backoff + jitter without global quota pause");
  }

  // 5. Restart recovery: stuck 'uploading' rows reset to 'pending' and persisted quota pause survives lookup
  {
    const owner = makeUniqueUser("shot-restart");
    const taskId = makeTask(owner);
    const b = makePngBuffer("stuck-upload");
    store.saveTaskScreenshot(taskId, "step_1.png", b, "image/png", {
      stepIndex: 1,
      sha256: store.computeBufferSha256(b),
      cloudStatus: "uploading",
    });

    const resetCount = store.resetStuckUploadingScreenshots();
    assert.ok(resetCount >= 1);
    assert.equal(store.getTaskScreenshot(taskId, "step_1.png")?.cloud_status, "pending");

    store.setScreenshotSyncState(owner, {
      paused: true,
      errorCategory: "daily_quota_exhausted",
      pauseReason: store.QUOTA_PAUSED_BANNER_MESSAGE,
      pausedAt: store.utcNowIso(),
      resumeAfter: new Date(Date.now() + 60_000).toISOString(),
      lastError: "quota exceeded",
    });
    const persisted = getEffectiveQueueState(owner);
    assert.equal(persisted.paused, true);
    assert.equal(persisted.error_category, "daily_quota_exhausted");
    console.log("PASS 5/10: Restart recovery resets uploading rows & preserves persisted quota pause");
  }

  // 6. Duplicate SHA-256 detection skips re-upload across tasks of the same owner
  {
    const owner = makeUniqueUser("shot-dedupe");
    const task1 = makeTask(owner, "Task 1");
    const task2 = makeTask(owner, "Task 2");
    const sharedBuf = makePngBuffer("identical-image");
    const sha = store.computeBufferSha256(sharedBuf);

    store.saveTaskScreenshot(task1, "step_1.png", sharedBuf, "image/png", {
      stepIndex: 1,
      sha256: sha,
      cloudStatus: "synced",
      cloudProvider: "firestore",
      cloudScreenshotId: "step_1.png",
      cloudChunkCount: 1,
      cloudUploadedAt: store.utcNowIso(),
    });

    const enrolled = enqueueLocalScreenshotForSync({
      ownerId: owner,
      taskId: task2,
      filename: "step_1.png",
      buffer: sharedBuf,
      mimeType: "image/png",
      stepIndex: 1,
      createdAtIso: store.utcNowIso(),
      fbAuth,
    });
    assert.equal(enrolled.cloudStatus, "synced");
    assert.equal(enrolled.queued, false, "Identical SHA-256 screenshot must not be re-uploaded");
    assert.equal(store.getTaskScreenshot(task2, "step_1.png")?.duplicate_of, `${task1}/step_1.png`);
    console.log("PASS 6/10: SHA-256 deduplication prevents duplicate Firestore uploads");
  }

  // 7. Chunk integrity check rejects corrupted local image before uploading
  {
    const owner = makeUniqueUser("shot-corrupt");
    const taskId = makeTask(owner);
    const b = makePngBuffer("original-bytes");
    store.saveTaskScreenshot(taskId, "step_1.png", b, "image/png", {
      stepIndex: 1,
      sha256: "0000000000000000000000000000000000000000000000000000000000000000",
      cloudStatus: "pending",
    });

    let uploaded = false;
    const res = await processOwnerScreenshotQueue({
      ownerId: owner,
      fbAuth,
      uploadFn: async (params): Promise<FirestoreUploadResult> => {
        uploaded = true;
        return { ok: true, screenshotId: params.filename, chunkCount: 1, uploadedChunks: 1, sha256: "" };
      },
    });
    assert.equal(uploaded, false, "Corrupted checksum must block upload");
    assert.equal(res.failed, 1);
    assert.equal(store.getTaskScreenshot(taskId, "step_1.png")?.error_category, "corrupted");
    console.log("PASS 7/10: SHA-256 integrity validation blocks corrupted uploads");
  }

  // 8. Probe/recovery after quota reset clears pause and resumes syncing
  {
    const owner = makeUniqueUser("shot-recover");
    const taskId = makeTask(owner);
    const b1 = makePngBuffer("recover-1");
    const b2 = makePngBuffer("recover-2");
    store.saveTaskScreenshot(taskId, "step_1.png", b1, "image/png", {
      stepIndex: 1,
      sha256: store.computeBufferSha256(b1),
      cloudStatus: "quota_exceeded",
    });
    store.saveTaskScreenshot(taskId, "step_2.png", b2, "image/png", {
      stepIndex: 2,
      sha256: store.computeBufferSha256(b2),
      cloudStatus: "quota_exceeded",
    });
    // Set pause expired in the past
    store.setScreenshotSyncState(owner, {
      paused: true,
      errorCategory: "daily_quota_exhausted",
      pauseReason: store.QUOTA_PAUSED_BANNER_MESSAGE,
      pausedAt: new Date(Date.now() - 86_400_000).toISOString(),
      resumeAfter: new Date(Date.now() - 1_000).toISOString(),
      lastError: "yesterday quota",
    });
    assert.equal(isOwnerQuotaPaused(owner), false, "Expired pause window must auto-clear");

    const res = await processOwnerScreenshotQueue({
      ownerId: owner,
      fbAuth,
      uploadFn: async (params): Promise<FirestoreUploadResult> => ({
        ok: true,
        screenshotId: params.filename,
        chunkCount: 1,
        uploadedChunks: 1,
        sha256: store.computeBufferSha256(params.buffer),
        verified: true,
      }),
    });
    assert.equal(res.migrated, 2);
    assert.equal(getEffectiveQueueState(owner).paused, false);
    console.log("PASS 8/10: Queue auto-clears expired quota pause & resumes uploads");
  }

  // 9. History & Replay local fallback stays intact when cloud sync fails or quota paused
  {
    const owner = makeUniqueUser("shot-replay");
    const taskId = makeTask(owner);
    const b = makePngBuffer("replay-img", 3072);
    store.saveTaskScreenshot(taskId, "step_1.png", b, "image/png", {
      stepIndex: 1,
      sha256: store.computeBufferSha256(b),
      cloudStatus: "quota_exceeded",
      cloudError: store.QUOTA_PAUSED_BANNER_MESSAGE,
    });
    const list = store.listTaskScreenshotsForTask(taskId);
    assert.equal(list.length, 1);
    assert.equal(list[0].has_local_cache, true);
    assert.equal(list[0].cloud_status, "quota_exceeded");
    const binary = store.getTaskScreenshot(taskId, "step_1.png");
    assert.ok(binary?.data.equals(b));
    console.log("PASS 9/10: History & Replay retains complete local image fallback during quota pause");
  }

  // 10. Strict user ownership isolation for SHA-256 deduplication and queue state
  {
    const ownerA = makeUniqueUser("shot-owner-a");
    const ownerB = makeUniqueUser("shot-owner-b");
    const taskA = makeTask(ownerA, "A");
    const taskB = makeTask(ownerB, "B");
    const sharedBytes = makePngBuffer("cross-user-bytes");
    const sha = store.computeBufferSha256(sharedBytes);

    store.saveTaskScreenshot(taskA, "step_1.png", sharedBytes, "image/png", {
      stepIndex: 1,
      sha256: sha,
      cloudStatus: "synced",
      cloudProvider: "firestore",
      cloudScreenshotId: "step_1.png",
      cloudChunkCount: 1,
      cloudUploadedAt: store.utcNowIso(),
    });
    assert.equal(store.findSyncedScreenshotBySha256(ownerB, sha), null, "Owner B must not match Owner A synced screenshot");
    store.setScreenshotSyncState(ownerA, {
      paused: true,
      errorCategory: "daily_quota_exhausted",
      pauseReason: store.QUOTA_PAUSED_BANNER_MESSAGE,
      pausedAt: store.utcNowIso(),
      resumeAfter: new Date(Date.now() + 3600_000).toISOString(),
      lastError: "quota",
    });
    assert.equal(isOwnerQuotaPaused(ownerA), true);
    assert.equal(isOwnerQuotaPaused(ownerB), false, "Owner A quota pause must not block Owner B");
    assert.equal(store.listTaskScreenshotsForTask(taskB).length, 0);
    console.log("PASS 10/10: Strict per-user isolation for dedupe & sync pause state");
  }

  console.log("\nALL 10 SCREENSHOT SYNC QUEUE TESTS PASSED.");
}

runTests().catch((err) => {
  console.error("TEST FAILURE:", err);
  process.exit(1);
});
