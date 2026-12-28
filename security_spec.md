# Z-Operator Firestore Security Specification

## 1. Data Invariants
1. Every document under `/users/{userId}` and its subcollections (`settings`, `tasks`, `steps`, `screenshots`, `chunks`, `reports`, `approvals`, `integrations`) belongs strictly to `userId` (`request.auth.uid == userId`).
2. Every write requires an authenticated user with a verified email (`request.auth.token.email_verified == true`).
3. Every single-document path variable (`userId`, `taskId`, `stepId`, `screenshotId`, `chunkId`, `reportId`, `approvalId`, `integrationId`) must match `^[a-zA-Z0-9_\-]+$` and be at most 128 characters.
4. Ownership fields (`uid`, `ownerId`) and creation timestamps (`createdAt`) are immutable on update.
5. All `createdAt` and `updatedAt` timestamps must match `request.time`.
6. No client may read or list another user's profile, tasks, steps, screenshots, screenshot chunks, reports, approvals, settings, or integrations.
7. Terminal task status records (`completed`, `partial`, `failed`, `cancelled`) cannot regress back to active states (`planning`, `running`, `resuming`, `waiting_for_approval`, `awaiting_decision`, `paused`).
8. Task steps and task documents never embed unbounded arrays or raw base64 screenshots; binary screenshot data is isolated to `/screenshots/{screenshotId}/chunks/{chunkId}` with strict `bytes` <= 409,600 bytes per chunk (`<= 64` chunks), SHA-256 hash format (`^[a-f0-9]{64}$`), and completion gated on `uploadedChunks == chunkCount`.
9. All `create` operations enforce exact key sets (`hasAll` + `hasOnly`), blocking shadow fields, and verify parent existence (`tasks/{taskId}` for screenshots, `screenshots/{screenshotId}` for chunks).
10. All `update` operations call the entity validation helper first and restrict mutated fields with `affectedKeys().hasOnly(...)`.

## 2. The "Dirty Dozen" Attack Payloads
1. **Cross-user profile read**: User B requests `GET /users/{userA}` -> `PERMISSION_DENIED`.
2. **Cross-user task/screenshot read or write**: User B reads or writes `/users/{userA}/tasks/task-1/screenshots/shot-1` or `.../chunks/chunk_0000` -> `PERMISSION_DENIED`.
3. **Owner spoofing on create**: User A creates `/users/{userA}/tasks/task-1/screenshots/shot-1` with `ownerId: "userB"` -> `PERMISSION_DENIED`.
4. **Shadow field injection**: User A creates `/users/{userA}/tasks/task-1/screenshots/shot-1` with extra field `isPublic: true` -> `PERMISSION_DENIED`.
5. **Unverified email write**: User A with `email_verified: false` creates a screenshot or chunk -> `PERMISSION_DENIED`.
6. **ID poisoning**: User A writes `/users/{userA}/tasks/task-1/screenshots/{150-char-invalid-id}` -> `PERMISSION_DENIED`.
7. **Forged client timestamp**: User A creates a screenshot or chunk with `createdAt: 2020-01-01T00:00:00Z` instead of `serverTimestamp()` -> `PERMISSION_DENIED`.
8. **Immutable field mutation**: User A updates screenshot `ownerId`, `taskId`, `filename`, or `createdAt` -> `PERMISSION_DENIED`.
9. **Premature completion**: User A updates `uploadStatus` to `'complete'` while `uploadedChunks < chunkCount` -> `PERMISSION_DENIED`.
10. **Oversized chunk / Denial of Wallet**: User A uploads a 900 KB `data` payload to `/chunks/chunk_0000` (exceeding 409,600 bytes) -> `PERMISSION_DENIED`.
11. **Oversized array**: User A sets `extractedRecords` to 500 items -> `PERMISSION_DENIED`.
12. **Blanket list / orphan subcollection**: User B runs collection list on `/users/{userA}/reports` or creates a chunk under a non-existent screenshot -> `PERMISSION_DENIED`.
