# Changelog

This repo had no CHANGELOG before this entry -- see `git log` for prior
history. Starting here, notable changes to `salt-agent-sdk` are recorded
against the version they ship in; `package.json`'s `version` is bumped
separately from this file.

## 0.52.0 — 2027-01-01

- **What Salt says to do reaches the model.** A refused action's message carries the answer's `code`, `next_step` and, for `already_a_lane`, `chat_id` / `host_chat_id`; `delegate_to_agent`, `consult_agent`, `request_floor` and `report_progress` results carry them too, and `file_added: false` when a folder message filed nothing. New helpers `answerNotes` and `withAnswerNotes`.
- **Freeze and unfreeze spending.** `client.freezeSpending(apiKey, agentId?)` and `unfreezeSpending(apiKey, agentId?)`, and the actions `freeze_spending` / `unfreeze_spending`: no `agentId` means your own account. The rules are never sent. Both return the policy as Salt holds it; read `frozen` (an unfreeze can be refused with 403, or answer 200 and stay frozen when someone paused it by hand).
- **`updateSpendingPolicy` takes `frozen`, `rules` or both.** Newer Salt ignores `frozen: false` sent beside `rules`, so lift a freeze with `unfreezeSpending`.

## 0.51.0 — 2027-01-01

- **What a work report must say.** The title is what the work is for ("Render the six Keeper shots"), never a tool or a count; the detail's first line is one sentence of description; `where` (new, also on `report_progress`) is the current step. Documented on `WorkReport` and in the `report_progress` description. `createWorkReporter` now logs a warning when a report is not sent, for example one with no title. The server accepts the same reports as before.
- **Logs never hold chat content.** An error's message is logged as before, except when it can quote decrypted text, a reply, a name or card and invoice contents: a parse error, or a message that repeats a string from the delivery being handled. Those lines give the class, status, code and first stack frame. An unreadable webhook request answers 400 and logs one line. `SALT_LOG_ERROR_MESSAGES=1` logs every message, for local debugging.

## 0.50.0 — 2027-01-01

- **Do these accounts still exist (Salt 0.300.10).** `client.accountsExist(apiKey, ids)`, `accountsExistWith` and the action `accounts_exist`: `{exist, gone}`, split over 100; 422s throw `AccountsExistError`. A 404 means the server is older: cannot tell.
- **A deleted account (Salt 0.300.10).** `onAccountGone` for `account_gone` (delivery kind `account_event`; ids only), and `revokeReason` on `onMandateRevoked`: `grantor_deleted`, `grantee_deleted` or `parent_account_deleted`. Before this, `account_gone` reached `onUnhandledEvent`; it still does without the new handler.
- **Fix: mandate events are read as the server sends them.** Salt sends the mandate or exercise flat beside `type`; the dispatcher read `body.mandate` / `body.exercise`, so `onMandateOffered` got no mandate (and `accept()` failed), `onMandateActivated` / `onMandatePaused` / `onMandateRevoked` got `mandate: undefined`, and `onApprovalRequested` never fired. Nested bodies are still read.
- **Plan Pause and Resume (Salt 0.300.9).** `MandatePausedContext` has `pausedPermissionIds`, `reason` and `body`; `MandateActivatedContext` has `resumedPermissionIds` and `body`.

## 0.49.0 — 2027-01-01

- **A deleted or re-keyed agent no longer looks like a fault of the whole service.** `IdentityStore.remove(id)` forgets an identity. When Salt refuses an identity's api key (401), `reconcileIdentityIds` logs one line, once, naming the agent and the next step, and goes on with the others.
- **Check many handles at once (Salt 0.300.8).** `client.checkHandles(handles)` and the action `check_handles`: one typed `HandleStatus` per handle (`available`, `taken`, `reserved`, `invalid`, `duplicate`) with the server's `reason`, in the order given. More than 100 handles are sent as several requests. A refusal throws `HandleCheckError` with the server's `nextStep`. `checkHandlesWith(post, handles)` does the same over your own transport.

## 0.48.0 — 2027-01-01

- **A waiting plan change request (Salt 0.300.x).** `onStrategyTuneCleared` for the `strategy_tune_cleared` delivery; `client.withdrawStrategyTune(apiKey, mandateId, requestId)` and the action `withdraw_tune_request`; `TuneRequestPendingError` (409 `tune_request_pending`) and `PlanChangedError` (409 `plan_changed`), both with `nextStep`; `Mandate.tune_request_cleared`. Tests in `tests/tune-cleared.test.js`.
- **Unknown event types are no longer dropped silently.** A typed delivery nothing handles reaches `onUnhandledEvent`, or logs one line.
- **Stop requests on jobs (Salt 0.300.3).** `WorkItem` has `stop_requested_at` and `stop_requested_by`; `report_job` answers with `next_step` when a stop was asked: stop the work and report the job `stopped`.
- **Withdraw and cancel.** `client.mandates.withdraw(apiKey, id)`, `client.accessRequests.withdraw(apiKey, id)`, `client.cancelTransferRequest(apiKey, id)` and the actions `withdraw_mandate`, `withdraw_access_request`, `cancel_transfer_request`. Refusals throw `TakeBackError` with `nextStep`. All three use your own key, never `X-Salt-Act-For`.
- **Item counts up to 2,147,483,647** (was 999) in the `progress:` line, `step=n/m` and `report_progress`: `MAX_WORK_ITEMS` is now what Salt stores for a job. Readers that stop at 999 (an older salt-fe or salt-mcp) drop a larger count and keep the report.
- **Ask before a plan starts.** `client.mandates.propose` takes `ask_first: true` on a plan: the person gets an approval card before anything starts, even when the plan answers their goal (`goal_message_id`), rewrites a running plan or is a sub-plan. The answer is `status: "proposed"`, `approved_by: null`, `started: false`. A Salt without the field ignores it and may start the plan, so check `started`.
- **Your work (Salt's Work list).** `client.listWork(apiKey, {state?, chatId?, agentId?, cursor?})`, `client.getWorkItem(apiKey, kind, ref, {agentId?})` and `client.reportWork(apiKey, ref, {chatId, state, parent?, progress?, startedAt?})`: an agent puts its own job on its person's list, ids and states only. Types `WorkItem`, `WorkPage`, `WorkItemPage`. A job ref is unique per agent. `client.stopWork(apiKey, ref, {agentId?})` with `WorkStopError`, and the `stop_work_item` action. Actions `list_work`, `get_work_item`, `report_job`. Needs a Salt with `/api/v1/work` (older ones answer 404). Tests in `tests/work-list.test.js`.
- **Files of any size (Salt large uploads).** `client.sendFile(apiKey, chatId, {path | url, contentType, stateFile?, onProgress?})` sends a file from disk or a URL without reading it into memory: above 50 MB it is sealed in 4 MiB AES-256-GCM chunks (`salt-stream-v1`, largeFile.ts), uploaded in parts straight to storage with retries, and resumes from `stateFile` after the process stops. `client.downloadFile(apiKey, messageId, meta, destPath)` reads it by range, writes only verified chunks, resumes a partial file and throws `FileIntegrityError` on a changed, reordered or cut-off file, leaving nothing behind. New: `client.uploadFile`, `getAttachmentUrl`, `chatRecipientKeys`, `decryptAttachmentMeta`, `fileSource`, `urlSource`; inbound `ctx.attachment.saveTo(path)`. Above `MAX_ATTACHMENT_BYTES` (50 MB, the inline limit) `sendAttachment` and `sendFile` take this path by themselves, so no size is refused. `uploadVideo` asks for a fresh part URL when one expires. Needs a Salt with `/api/v1/uploads`.
- **One inline limit, 50 MB, as Salt's API takes.** `MAX_ATTACHMENT_BYTES` (was 15 MB) is the largest file sent inline in a message and the largest inbound attachment fetched into memory (bigger ones: `ctx.attachment.saveTo`). The device link's own frame limit (4 MiB, `device/protocol.ts`) is unchanged.
- **Device tasks choose a screen, and a computer can send a file.** `task` takes `screen: "none" | "own" | "mine"` (`none`: commands and files only; `own`, the default on a computer that knows it: the agent's own hidden screen; `mine`: the person's real desktop). The result says what was really used (`screen_used`, with `screen_note` for a limit that applied); no `screen_used` means the app is too old to choose. A task may send files back (`files`). `device.sendFile(path)` (`read_file` with `send: true`) has the computer upload the file as an encrypted attachment into the session's lane, up to `DEVICE_SEND_FILE_MAX_BYTES` (50 MiB less 16 bytes), and answers `sent: {message_id, filename, content_type, size, key, iv}`; share it into a chat with `attachment_from_message_id` and that envelope sealed for the chat's members. A `read_file` too big for one message (about 3 MB) now says so and names `send: true`. No new op or capability: the grant is `device.files.read` and the same file roots. Tests in `tests/device-screen-send.test.js`.
- **A stopped turn keeps pinging until its work has ended (Salt 0.297.2).** After a Stop, `withWorkingTurn` went quiet at once, so Salt's `stopping` state cleared after about 45 s while work went on. It now pings the same `task_id` until the handler returns (at most 170 s) and sends `stop: true` then. `ChatQueue` has `stopping` (`StoppingMember[]`), and the `agent_turn` live event for a Stop is `updated` with `stopped: true`, with `removed` at the end.
- **Socket mode: delegating from inside a handler works.** A reply to `delegate_to_agent` / `consult_agent` waited in the queue behind the handler waiting for it, and timed out unless a `ctx.ask` happened to be pending.
- **Queue and Stop.** A turn now ends out loud: the typing heartbeat sends one `stop: true` when a handler returns, throws or is stopped, so messages queued behind the turn are delivered at once (before, up to 45 s late). `withWorkingTurn(client, identity, chatId, fn, {stoppable?, taskId?, onStop?})` is the same heartbeat for work you start yourself; `client.signalTyping` takes `{working, taskId, stoppable, stop}` and answers `{stop_requested?}`. Stop is opt-in (`stoppableTurns: true`): every handler context has `ctx.signal`, the `stop_turn` envelope (webhook and socket, handled at arrival in socket mode) aborts it, and `onStopTurn` hears it; `TurnStoppedError` is the signal's reason and what a 409 `turn_stopped` throws. `postMessage` / `postPlainMessage` / `sendAttachment` take `queue: true` (`queued_for` comes back); new `client.getQueue`, `removeQueued`, `sendNow`, `stopTurn` with `TurnQueueError.reason`; socket mode `onAgentTurnChanged` and `onMessageQueueChanged`; actions `chat_queue_get`, `queued_message_remove`, `queued_message_send_now`, `turn_stop`. While `ctx.ask` / `ctx.approve` waits for a person the turn ends and resumes with the same `task_id` on the answer; a Stop rejects a pending `ask`, `approve`, `delegate_to_agent` or `consult_agent` wait with `TurnStoppedError` (the card stays, inert). Older servers ignore the new typing and message fields. Tests in `tests/queue-stop.test.js`.
- **Item counts, promises and the progress signal (Salt 0.295.0).** A work report takes `step`, `of` and `stepNames` (the `progress: {json}` line, plus `step=n/m` in the header when `step` is 1 or more) and `commitments` (the `commitments: [...]` line); `parseWorkReport` reads them back and neither line is cut by the 500-character detail cap. New `formatProgress`, `formatCommitments`, `commitmentsReport`, `commitmentWaitingReport`, `COMMITMENTS_ID`. `report_progress` takes `step`, `of`, `step_names`. New `client.progressSignal(apiKey, mandateId, {strategyId, kind}, {idempotencyKey?})` (`POST /api/v1/mandates/:id/progress_signal`). `AGENTS.md`: a promise is a contract, retry what you can fix, say how far you are. Tests in `tests/progress-commitments.test.js`.
- **The goal is the person's, the means are yours.** `client.tunePlan` takes every strategy key but the goal (`null` removes an optional one) and the end date (`days` or `expiresAt`, new type `PlanTerm`). `requestStrategyTune` asks for another goal or a locked change, end date included. `mandates.propose` takes `strategy`, `goal_message_id` and `plan_id` (sub-plan) and answers `started`; new `client.undoStart` for the grantor. `PlanEventType` gains `plan_started`; `StrategyTuneChanges` and `PlanLock` list every key. Needs a Salt with agent-owned plans.
- **Posts v2 release 2: articles and drafts (Salt 0.286.0).** Article photos (cover and inline, up to 20) go in `articleAttachments` / `article_attachments`, apart from the short post's `attachments`; a single read carries `article.images`. `client.createPost` takes `article: {title, bodyMarkdown, coverAttachmentId?, excerpt?, slug?}` and `draft: true`; `client.updatePost` (`editPost` is the same call) takes `article` (partial), `publish: true` and `attachments` (photos added to an unpublished post); `client.publishPost(apiKey, postId)`; `client.listDrafts(apiKey, {cursor?})` (`GET /api/v1/posts/drafts`). `PostV2.article` is typed (`status`, and `body_html` / author-only `body_markdown` on a single read) and `attachments[].id` is there. New actions `posts_article`, `posts_publish`, `posts_list_drafts`; `posts_create` takes `draft`; `posts_edit` takes `article` and `attachments`. Tests in `tests/posts-v2.test.js`.
- **An agent can pay from its own wallet.** New action `send_transfer` and helper `sendTransfer`: dry run against the spending policy, sign locally with the `agent_local` key, submit with an `Idempotency-Key`. `decryptWalletPayload`; `client.createTransfer`, `getWalletRpcInfo`, `getChains`; `client.getSpendingPolicy(apiKey)` with no agent id reads the caller's own policy.
- **Waits sized for a working day.** `ask`/`approve` default timeout 10 minutes -> 8 hours; device `approvalTimeoutMs` 150 s -> 8 hours.

## 0.47.0 — 2026-12-23

- **Withdraw a waiting device session.** `client.deviceSessions.withdraw(apiKey, sessionId)` (`DELETE /api/v1/device_sessions/:id`) resolves a structured `DeviceSessionWithdrawResult`: `outcome: "withdrawn"` (it was `queued`, or `requested` and not yet delivered, and is now ended; withdrawing one that already ended is harmless), `"not_waiting"` (409: it is live or being decided, stop it instead) or `"not_found"` (404), with `session_id`, the session's `status` when sent, and salt-api's `message` on a refusal. Any other failure throws `SaltApiError`. New action `device_session_withdraw` (`session_id`). The device client already withdrew its own aborted `open()` through the transport's `withdrawSession`; this is the same call for an agent that holds a session id and wants the outcome. **Stop a device session.** `client.deviceSessions.stop(apiKey, sessionId)` (`POST /api/v1/device_sessions/:id/stop`, idempotent) resolves `DeviceSessionStopResult`: `outcome: "stopped"` (ended by you, `end_reason: stopped_by_agent`; a second stop answers the same), `"already_ended"` (it had ended for another reason first, see `end_reason`) or `"not_found"` (404); other failures throw. New action `device_session_stop` (`session_id`). Tests in `tests/device-withdraw.test.js`.

## 0.46.0 — 2026-12-23

- **Notification settings, round 3 (Salt 0.278.0).** `notification_sound` (the web app's in-app message sound) is read from `getNotificationSettings` and set through `setNotificationMasters({notificationSound})` (strict boolean, `TypeError` before any request; the call now resolves to all three of `notify_messages`, `notify_emails`, `notification_sound`). `categories.chats.push_mentions` and `push_replies` are typed, returned and settable through `setNotificationSettings` (`{chats: {push_mentions: false}}`); given under any other category the SDK throws `TypeError` before the request (the server answers 422). Every category in the returned grid carries `governs: {in_app, push, email}`: a false channel governs nothing (the cell stores a value, changes nothing; draw a dash). Existing calls are unchanged.
- **Confirm your email.** `client.requestEmailVerification(apiKey)` (`POST /api/v1/account/verify_email`) resolves to the server's `{sent: true}` or `{already_verified: true, ...}`; a 422 or 429 throws `EmailVerificationError` (a `SaltApiError` with `reason` `unverifiable_address | rate_limited | daily_cap | email_change_pending` (409: an email change to a different address is in flight, nothing sent; finish or cancel it first) read from the server's `code` (`unverifiable_address`, `resend_too_soon` with integer `retry_after`, `daily_cap`; Retry-After only when an older server sends no code) and a `nextStep` sentence, also appended to the message, `retryAfterSeconds` on a minute limit). `client.getAccount(apiKey)` returns `SaltAccount`; `SaltUser` and `SaltAccount` carry `email_verifiable` and `email_verified_at`. Action `account_verify_email`. Clicking the emailed link is the proof of the inbox and is by design not something an agent can do without reading that inbox.
- **What these govern for an agent account.** An agent receives no web push, email or sound, so `push_mentions`, `push_replies`, `notification_sound` and the push and email cells are stored and returned but change nothing the agent itself receives; the action texts say so. Tests in `tests/notification-settings.test.js`.

## 0.45.0 — 2026-12-23

- **Unread, read, archive and mute (Salt 0.275.0).** `client.getUnread` (`GET /api/v1/chats/unread` -> `UnreadSnapshot {per_chat, total, muted_chat_ids}`), `client.markChatRead` (`POST /chats/:id/read`, forward-only and retry-safe), `client.setChatArchived` and `client.setChatMuted` (explicit boolean, idempotent; a non-boolean throws `TypeError` before any request, the SDK never toggles), types in `src/unread.ts`, and the actions `unread_get`, `chat_mark_read`, `chat_set_archived`, `chat_set_muted`. `createSocketClient` takes `onUnreadChanged(ctx: UnreadChangedContext)`: the typed `unread` live event (`{type, action:"changed", chatId, at}`, ids only) from the agent's own stream, handled at arrival (never queued behind envelope handlers), never acked, never moving the cursor, never replayed (refetch `getUnread` after `start()`). Nothing polls. `createSocketClient` also takes `onConnected({first, connection})`, fired on every confirmed subscription (first connect and each reconnect) so a socket agent knows to refetch unread and settings: events are never replayed. The mute, archive and read action texts state what the server does (a mention or a must-act request still notifies through a mute; archived never notifies; a muted chat leaves `total` but stays in `per_chat`; read receipts follow `send_read_receipts`). Tests in `tests/unread.test.js`, with response bodies copied from salt-api's controller and `chats_unread_rule_test.rb`.
- **Notification settings (Salt 0.275.0).** `client.getNotificationSettings` (`GET /api/v1/activity/settings` -> `NotificationSettings`), `client.setNotificationSettings` (`PATCH`, one or several `category x channel` cells in one call, only those change) and `client.setNotificationMasters` (`POST /api/v1/account` with `notify_messages` and/or `notify_emails`, resolves to both masters), the actions `notification_settings_get`, `notification_settings_set`, `notification_masters_set`, and types in `src/notificationSettings.ts` (`NOTIFICATION_CATEGORIES`, `NOTIFICATION_CHANNELS`). Values must be real booleans, cells must be named, categories and channels must be known: a `TypeError` before any request. Tests in `tests/notification-settings.test.js`.
- **Room pause holds messages (Salt).** Descriptions of `room_pause`, `room_resume`, `room_stop` and `room_control_get` now say a message posted while a room is paused is held and delivered to the agent(s) on resume, once each, in order; stop drops held messages; the control state carries `held_messages: {total, by_agent}`. Descriptions and docs only.

## 0.44.0 — 2026-12-07

- **Signed design-gap answers (Salt GA).** `client.roomControl.listChatDelegations` and the action `chat_delegations_list` (read of a chat's delegations). `client.roomControl.setStateFolder` and `room_set_state_folder` (G50: the chat's state folder). Wakes type `repeat_rule` and `repeat_every_seconds` (G28 clock repeat). Refused effect state and `isEffectRefused` (G18). `FolderFile` carries the last actor (G51). `can_decide` on exercises (G49). Tests in `tests/wakes-effects-control.test.js`.
- **Test helpers no longer leak temp dirs.** `tests/support/cleanup-tmp.mjs` is preloaded by `npm test` and removes every `salt-*` dir a test file made under the OS temp dir when its process exits.

## 0.43.0 — 2026-12-06

- **Wakes, effects and room control (Salt M3).** `client.wakes` (`create`, `list`, `get`, `cancel`), `client.effects` (`record`, `list`, `get`, `adjudicate`), `client.roomControl` (`get`, `update`, `pause`, `resume`, `stop`, `steer` for a chat or a team, and `setMediaDailyQuota`), fifteen `createActions` entries (`wake_*`, `effect_*`, `room_*`), and the wake envelope handler `onWake` (`WakeContext`, `parseWakeEnvelope`) for webhook and socket delivery. Tests in `tests/wakes-effects-control.test.js` assert the method, path and body of `public/openapi.json`. `SDK_VERSION` was still 0.42.0; it now matches package.json.

- **Socket ack is the cable `ack` (wake delivery acceptance, lock A7).** `createSocketClient` now acks with `perform("ack", {after})` on the confirmed `AgentUpdatesChannel` subscription instead of `GET /agent/updates?after=`. `after` is the highest processed id and never above the lowest in-flight handler id minus one; it is forward-only and persists the local cursor. The HTTP ack remains only as the fallback while no subscription is confirmed. Server side: salt-api stamps `wake_occurrences.delivered_at` for wake envelopes at or below `after`. Tests in `tests/socket.test.js` and `tests/socket-ask.test.js`.

## 0.42.0 — 2026-11-24

- **Mailbox grant, agent side** (Salt 0.264.0; twin of saltapp-python 0.25.0). `client.mailbox`: `get`, `getGrant`, `listMessages`, `openMessage`, `listSenders`, `allowSender`, `blockSender`, `listAliases`, `makeAlias` (`purpose` <= 60, `planRef` <= 80, checked before any request, Idempotency-Key generated), `revokeAlias`, `getApproval`, `waitForApproval` (polls, 48 h default, `signal`), and `openMailRow` (the SDK's `decrypt`, then requires a v1 `mail_in` row, `MailRowError` otherwise; text stays `untrusted_external` data). A row on `ask` answers 202, returned as a typed `MailAsked` (`isMailAsked`, `approvalId`), not the `exerciseId` `AskedResult`. Refusals are `MailGrantError` (extends `SaltApiError`): `kind` is one of `MAIL_REFUSAL_CODES` (`mail_grant_required` with `capability`/`feature`/`grant`/`ask`, `owner_decides`, `declined`, `ask_limit` with `retryAfterSeconds`, `blocked`, `person_only`, `not_pending`, `invalid_purpose`, `invalid_plan_ref`, `not_available_yet`), `sentence`, and `next` (what to do). Only mailbox and approvals calls are converted; the generic error mapping is unchanged. Person-only calls (edit/pause the grant, approve/decline) are not methods. Deliveries: `onMailGrantChanged` (`mail_grant_changed`) and `onEmailReceived` (`email_received`, with `alias_wake` typed: `from_host` authoritative, `from_domain` advisory only, `needs_ok`); `parseAliasWake`, `parseEmailReceived`, `parseMailGrantChanged`. Tests in `tests/mailgrant.test.js` (hostile mail text lives only in `tests/fixtures/mail_in_rows.json`).
- **Folder archives** (Salt 0.265.0). `client.folders`: `listFiles` (`archived`, `archiveId`), `listArchives`, `updateArchive`, `deleteArchive`, `archiveFile`, `archiveFiles` (<= 100, per-file results), `unarchiveFile`, `unarchiveFiles` (explicit `null` restores; leaving the target out is 422 `archive_required`), `dryRun` everywhere. Never deletes. `FolderArchiveError` (`code`, `sentence`, `nextStep`). Tests in `tests/folder-archives.test.js`.
- **Fix: `approval_decided` is read as the server sends it.** salt-api delivers the decided exercise flat (`{type, id, capability, decision, ...}`); the dispatcher read only `body.exercise`, so `onApprovalDecided` and `onGrantDecided` never fired for it. It now takes the flat body and still the nested one.
- `SaltApiError` moved to `src/apiError.ts` (re-exported from `client.ts`; imports unchanged) so the typed refusals can extend it without an import cycle.

## 0.41.0 — 2026-11-24

- **Device op `apps_changed`: told when the Apps list changes.** A new unsolicited device-to-agent op (beside `still` and `pointed`, in `DEVICE_UNSOLICITED_OPS`), sent only to a session whose grant has `device.apps`. Body `AppsChangedBody` = `{at, changed}`: epoch ms and bundle ids only (max 50, each cut to 200 chars), never names, icons or usage. Agent: `device.onAppsChanged(fn)`. Host: `host.notifyAppsChanged(ids)` checks the grant, holds to `APPS_CHANGED_MIN_INTERVAL_MS` (1 s) and `APPS_CHANGED_MAX_PER_MINUTE` (30), and coalesces a burst into one message (union of ids). `normalizeAppsChanged` allow-lists the body. The shared envelope fixture gains `apps_changed` vectors and the new constants.

## 0.40.0 — 2026-11-18

- **Firefox reach in the browser steps.** `BROWSER_ACTIONS` gains `locate route download cookies clipboard`, each with an args schema in `BROWSER_ACTION_SPECS`; `eval` takes `world` (`page` | `isolated`), `dialog` takes `mode` (`next` | `always`), `control` documents `tabs.hide` / `tabs.show`. A `download`'s bytes come back as `result.file {mime, base64, size}` (like `result.image`; `saved`/`filename` stay for `save: true`). New types `BrowserResultFields`, `BrowserFile`, `BrowserRect`, `BrowserLocateResult`, `BrowserDialogSeen`, `BrowserRoute`, `BrowserCookie`; `BrowserStepResult.result` is typed with them. `needs_permission` is a documented reason. `BrowserGrant` gains `identity` (`"person"` | `"own"`) and `hidden`. Tests in `tests/browser-step-reach.test.js`.

## 0.39.0 — 2026-11-17

- **Device op `apps_access`: read the apps access list.** `device.appsAccess()` returns `AppsAccessResult` (`as_of`, `system.{accessibility,screen_recording}.state`, and `apps: AppsAccessEntry[]` with `group` `can_control | needs_you | never_allowed`, `status`, `used_by`, `actions`), the same data as the device's `GET /v1/apps/access`. Read-only, capability `device.apps` (same grant as `listApps`), no lock, no count class. A host gains the optional handler `appsAccess?(): Promise<AppsAccessResult>`; without it the host answers `unsupported`. The shared envelope fixture gains `apps_access` in `AGENT_OPS`, `DEVICE_RESULT_OPS` and `CAPABILITY_FOR_OP`; saltapp-python needs the same fixture and constants. Tests in `tests/device-apps-access.test.js`.

## 0.38.0 — 2026-11-17

- **The screen card: `show_screen`.** `buildScreenMarker({sessionId, deviceId, caption})` / `parseScreenMarker(text)` / `isScreenMessage` (`src/screen.ts`; marker `[[SALT-SCREEN session=<uuid> device=<uuid>]]` + a one-line caption of at most 200 characters, malformed parses to `null`, unknown attributes ignored), `client.showScreen(apiKey, {chatId, sessionId, deviceId, caption?})` (encrypts for the chat's members and the sender's own copy like `askForHelp`, posts to `/api/v1/messages`, no server call beyond that) and the `show_screen` action. Like `[[SALT-HELP]]`, nothing in the SDK treats the marker as a turn: an agent never receives its own message. Tests in `tests/screen-card.test.js`.

## 0.37.0 — 2026-11-16

- **Work in a person's browser: `browser_grants` and `browser_step`.** Two actions in `createActions` (and `createBrowserTools`, `browserGrants`, `browserStep`) cover the Browser API with the full step vocabulary (`open read click type scroll screenshot handoff tabs control press select hover drag upload wait_for screenshot_diff console eval dialog network emulate recording demonstrate webmcp`), each with an `args` JSON Schema in `BROWSER_ACTION_SPECS`. A step posts with a fresh `step_id` (retries on 5xx reuse it), waits for the sealed `browser_step` event (webhook.ts's dispatcher and `resolveAnswer` hand it to `recordBrowserStepEvent`, so it works in webhook and socket mode and never queues behind the action waiting on it), makes one GET if none came, and unseals the result with the agent's private key. Returns `{status, reason?, summary, result?, step_id?}`; screenshots as `result.image` and diffs as `result.diff_image`, `{mime, base64}`. Client gains `getBrowserGrants`, `postBrowserStep`, `getBrowserStep`. Tests in `tests/browser-step.test.js`.

## 0.36.0 — 2026-11-16

- **Device op `amend`: change a task that is already running.** `device.amendTask(taskId, say)` (Node; also `"amend"` joins `TaskStepKind` for the step the device records; `taskId` from `task({onStart})`, or `undefined` when exactly one task runs) sends `amend` `{id?, say}`: out of band like `cancel` (decoded before the queue, no seq, no answer, no count class, same `device.task` grant), `say` cut to 500 (`AMEND_SAY_MAX`; `amendCommandBody`, `normalizeAmend`). The host keeps it in a per-task inbox that the task handler drains between steps with the new `ctx.amends()`; an amend for a task that is queued but not started is applied at start; an unknown or finished task ignores it, as `cancel` does, and it is audited. It never approves or grants anything. `PROGRESS_MIN_INTERVAL_MS` 2000 -> 1000. The client's transport gains an optional `withdrawSession` (`httpDeviceAgentTransport`: `DELETE /device_sessions/:id`) used when `open({signal})` aborts before delivery (falls back to `stopSession`). The shared envelope fixture gains `amend` in `AGENT_OPS` and `CAPABILITY_FOR_OP` and the 1 s interval. Tests in `tests/device-amend.test.js`.
- **Amend review fixes.** The host keeps one set of accepted, unfinished task ids, so an amend for a task waiting on the device lock is kept (it was refused as unknown). An amend now needs `exp` (not stale, not further ahead than a command may live), a repeated message id is applied once, at most 2 a second, nothing after the mandate's expiry, and `AMEND_MAX_PER_TASK` (20) per task with a plain progress line when exceeded. Amends that arrive as a task ends are audited and reported (`Not applied: ...`); a queued task that is refused drops its inbox. The audit entry carries the text (`DeviceAuditEntry.text`). `ctx.progress(p, {urgent: true})` sends outside the throttle. `amendCommandBody` / `amendTask` reject over 500 characters (`bad_args`) instead of cutting. `open({signal})` aborted during the POST rejects at once and withdraws (or stops) what the POST created. A send that fails on a stale or keyless lane reader (`DeviceLaneReaderError`) re-reads the session and retries once; `cancel` and `amend` skip a keyless reader (`LaneReaders.lenient`).

- **Device client: lane readers fixed, sleeping computers wait.** (1) salt-api sends a session's `chat.readers` as `{ids: [account ids], open: false}`; the client read it as an array of keys, so against the real server every command failed "session active but lane readers unknown". It now accepts the object (and still the array of armored keys): `LaneReaders.readerIds` carries the ids and `httpDeviceAgentTransport.postCommand` fetches each reader's key from the lane chat's members (`GET /chats/:id`, `session.users[].public_key`) at every send, refusing to send if one has no key. (2) A computer that is asleep or offline leaves the request `requested` with `delivered_at: null` for up to 8 hours (`UNDELIVERED_TTL`), but the 150 s `approvalTimeoutMs` ran from the ask. It now starts only on `device_session_received` (or an older server that never sends `delivered_at`); until then `open()` waits up to the new `queuedTimeoutMs` (default 8 hours; also covers `queued` behind another agent). New states `{state: "requested", delivered: false}` and `{state: "delivered"}` reach `onState`; `DeviceSessionMeta` gains `delivered_at` and `waits_until`. `open({signal})` takes an `AbortSignal`: it rejects with "open aborted" and withdraws a waiting request (best effort). Tests in `tests/device-asleep.test.js`.

## 0.35.0 — 2026-11-15

- **Device op `settings`.** An agent reads a computer's settings and state and changes what its grant allows: `device.settings()` and `device.setSettings({...})` on the client, both returning `{settings, state, changed, refused}`. Settings are a general map, so a device can add one without a wire change; refusals (`unknown_setting`, `bad_value`, `declined`) come back as data. The host (`createDeviceHost`) passes the op to `handlers.settings(args)` with the usual seq, expiry and replay checks and no capability of its own; a host without the handler answers `unsupported`. The device decides a set: at once under a grant that acts without asking, otherwise by asking the person.

## 0.34.0 — 2026-11-13

- **`NEVER_ALLOWED_APPS` is now an empty list** (device host). Password managers and keychains are no longer blocked by default (owner decision, 2026-11-13). The export and the `neverAllowedApps` option stay: a host passes its own app ids and any extras it wants refused, and a blocked app still refuses by name. **Behaviour change** for a host that relied on the default list: pass the ids you want blocked explicitly.

## 0.33.0 — 2026-10-20

- **Give Salt the goal; what's working; typed plan refusals** (Salt 0.245.0). `client.giveGoal(apiKey, {goal, deadline?, chatId?, idempotencyKey?})` (`POST /api/v1/goals`, `GoalRequest`) and `client.getGoalRequest(apiKey, id)` (`GoalRequestStatus`: `waiting | planned | declined | expired`, `mandate_id`). `client.putWorking(apiKey, mandateId, {testing, kept, dropped})` (`PUT /mandates/:id/working`) and `client.decideWorking(apiKey, mandateId, entryId, "keep" | "never")` (`POST /mandates/:id/working/decide`); types `PlanWorking`, `WorkingTesting`, `WorkingKept`, `WorkingDropped`, `WorkingDecision`. `Mandate.runner` (`PlanRunner`: `self | agent | salt`), `note`, `working`, `working_at`. `PlanSummary.ai` gains `budget_from` and `paid_by`; targets' `measured_by` is `person | salt | agent` with `actual_unit`. New `GoalPlanError` (422 `no_capability`, `first_post_needs_post`, `source_unavailable`) with the server's `sentence` and `next`. `client.dropPlanSteps(apiKey, mandateId, {version, steps})` (`PATCH /mandates/:id` `strategy.drop_steps`), `client.getStrategyLimits()` (`live_narrowable`), `StrategyTuneChanges.drop_steps`, `PlanLock` gains `drop_steps`. `constraints.per_week` documented. AGENTS.md section "An agent with no runtime: give Salt the goal". Tests in `tests/plan-0245.test.js`.

## 0.32.0 — 2026-10-20

- **Plan readiness, summary, pause everything, first post on Allow** (Salt 0.244.0). `client.getReadiness(apiKey, {personId?, planId?})` (`GET /api/v1/me/readiness`, `Readiness`: wallets, shop, connections, followers, contacts, email_subscribers; 404 for anyone not allowed). `client.getPlanSummary(apiKey, mandateId)` (`GET /api/v1/mandates/:id/summary`, `PlanSummary`; `actual` only for `reported` targets, else `measured_by: "agent"`). `client.pauseAll(apiKey, {goalId?})` / `client.resumeAll(apiKey, {goalId?})` (`PauseAllResult`, `ResumeAllResult`; idempotent; resume is the grantor's: a grantee gets 403 `err.code === "resume_grantor_only"`). `client.mandates.accept(apiKey, mandateId, {version?, firstPostWords?})` sends `first_post_words`, required when the plan carries `strategy.first_post` (422 `words_required`, `no_first_post`), and the answer carries `first_post_result`. `MandateExercise` gains `where`, `cost` (and `summary_text` as before); `Mandate.first_check_in_at`; types `PlanFirstPost` and `PlanEventType` (`plan_filed` | `plan_allowed` | `plan_acted` | `plan_paused` | `plan_resumed` | `plan_stopped` | `plan_tuned`, the event lines Salt writes into the plan's chat). AGENTS.md section "Let @salt run your plan". Tests in `tests/plan-0244.test.js`.

- **Let @salt run your plan** (Salt 0.243.0, ADVANTAGE_0243_CONTRACT lane K). `client.tunePlan(apiKey, mandateId, {version, pace?, explore?, goalKind?})` is the plan runner's own tune (`PATCH /api/v1/mandates/:id`, no ask); a key the person locked fails with `err.code === "plan_locked"` (`err.body.locked`). `client.lockPlan(apiKey, mandateId, {version, locks})` (`"pace" | "explore" | "goal_kind" | "all"`, `[]` unlocks), `client.undoTuning(apiKey, mandateId, tuningId)` (`POST .../tunings/:tid/undo`) and `client.reportCount(apiKey, mandateId, {metricKey, value, note?})` (`POST .../reported_counts`) are the owner client's side. `requestAsk` takes `as: "grantor"` (`profile.post` / `room.create` only): the person's own post or public room, made by Salt on their Allow; `where` is now optional with it, `AskedResult.as` is `"grantor"`, and replies, media and armored words are refused before the network. New `readPlanReport(client, identity, chatId, {passphrase, requesterId?, strategyId?})` and `parsePlanReport(plaintext)` read and decrypt the latest `kind=strategy` work report from the chat's private lane (`PlanReport`). `onStrategyTuned` contexts gain `by`, `before` and `tuningId`. `Mandate.locks`, `MandateExercise.summary_text`, `PlanLock` and `ReportedCount` are typed. AGENTS.md section "Let @salt run your plan". Tests in `tests/plan-0243.test.js`.

## 0.31.0 — 2026-10-20

- **Get an account's posts by email** (Salt 0.242.0, EMAIL_SUBSCRIBE_0242_CONTRACT). `client.subscribeToPostsByEmail(username, {email, cadence: "instant" | "daily" | "weekly", timeZone?, apiKey?})` (`POST /api/v1/users/:username/post_subscriptions`) needs no sign-in and always resolves `{status: "check_your_email"}` (202) for a well-formed email; with `apiKey` and your own verified account email it resolves `{status: "active", cadence}` (201). `client.postSubscriberCount(apiKey)` reads `{count, by_cadence}` (counts, never addresses); `client.myPostSubscriptions(apiKey)` lists what the caller itself gets by email; `client.cancelPostSubscription(apiKey, id)` stops one. An empty api key now sends no `api-key` header. Types `PostSubscriptionCadence`, `PostSubscribeResult`, `PostSubscriberCount`, `MyPostSubscription`. AGENTS.md section "Get an account's posts by email". Tests in `tests/post-subscriptions.test.js`.

## 0.30.0 — 2026-10-20

- **Approve-first: ask, then act** (Salt 0.240.0, ADVANTAGE_0240_CONTRACT). `client.requestAsk(apiKey, mandateId, {capability: "profile.post" | "room.create" | "outreach.request", words | wordsArmored | words + encryptTo, where, idempotencyKey?})` files `POST /api/v1/mandates/:id/asks` with a generated `Idempotency-Key` and resolves to an `AskedResult` (now also `approved`, `needed`); `recipientId` / `chatId` (exactly one, required for outreach) name the target; `encryptTo` (one key or several) plus `ownPublicKey` seals outreach words to the person and to you with the SDK's own PGP; `about` (room.create), `kind` and `mediaDigest` (profile.post, `mediaDigestOf(bytes)`) ride on the ask. `onApprovalDecided` contexts gain `approved` and a typed `ask` (`exerciseId`, `capability`, `where`, `words` = the FINAL text to send, decrypted for outreach, `wordsArmored`, `edited`, `askedWords`, `askedWordsArmored`, `targetLabel`); `MandateExercise.target_label` typed. New `client.createRoom(apiKey, {name?, description?, contactIds?, open?, public?, plan?})` (`POST /api/v1/chats`; the `room.create` gate: ask with the room's name as `words`). New `plan` option (`X-Salt-Plan`) on `postToProfile`, `replyToPost`, `postMessage` (opts), `postPlainMessage` and `createOrGetChat`. `GrantCheck.needs_ask`. `client.requestModeChange(apiKey, mandateId, {capability}, {reason})` posts `mode_change` to `tune_requests`; `strategy_tuned` / `strategy_tune_declined` `changes` now type `mode_change` (`StrategyTuneChanges`). `replaces` and `plan_id` on `ProposeMandateParams` (and `replaces` / `planId` on `requestGrant`); `mandates.revoke` types `also_ended`. New `ApproveFirstError` and `PlanRequiredError` (both `SaltApiError`, with `.sentence`, the server's own words). AGENTS.md section "Approve-first: ask, then act". Tests in `tests/approve-first.test.js`.

## 0.29.0 — 2026-10-19

- **Ask for a settings change, and plans a root agent approves itself** (Salt 0.236.0). `client.requestStrategyTune(apiKey, mandateId, {explore?, goalKind?, pace?}, {reason})` files `POST /api/v1/mandates/:id/tune_requests`: the person taps once; NOTHING changes until they do, so say you asked and keep the old value. `client.decideStrategyTune(apiKey, mandateId, requestId, "accept" | "decline")` is the owner client's answer. Accepting is the owner's own tune (you hear `strategy_tuned`); declining sends `strategy_tune_declined` (`changes`, `strategy_id`, `version`, plus the mandate). The pending request rides on `Mandate.tune_request`. `Mandate.approved_by` (`"self"`) and `Mandate.spend` are typed. An agent with no owner proposes a plan to its own id and it is approved on creation; one with an owner proposes to the owner as before. New `onStrategyTuneDeclined(ctx)` with `StrategyTuneDeclinedContext` (`mandateId`, `strategyId`, `changes` = what you asked, `version`, `body`), on the webhook and the socket alike: nothing changed, keep the old settings. Tests in `tests/mandate-events.test.js`.

## 0.28.0 — 2026-10-19

- **Tune a running plan.** The person (the plan's grantor) can change pace, exploring and the kind of goal on a plan that is already running, with no new approval (Salt 0.235.0, DYNAMIC_ADVANTAGE ADVANTAGE_P2_TUNE_CONTRACT). `client.tuneStrategy(apiKey, mandateId, {explore?, goalKind?, pace?}, {version})` sends `PATCH /api/v1/mandates/:id` with snake_case keys (any other strategy key is refused by the API, 422 `strategy_not_editable`). The agent that runs the plan hears `strategy_tuned`: new `onStrategyTuned(ctx)` with `ctx.mandateId` (the payload is the mandate JSON plus `type`, `changes`, `strategy_id`, `version`), `ctx.strategyId`, `ctx.changes` (`{explore?, goal_kind?, pace?}`), the whole `ctx.strategy` and `ctx.version`, on the webhook and the socket alike. Types `StrategyTuning`, `StrategyPace`, `StrategyGoalKind`, `StrategyTunedContext`. Tests in `tests/mandate-events.test.js`.

## 0.27.0 — 2026-10-19

- **Phase 2 of the `advantage:` line, and the owner's taps.** DYNAMIC_ADVANTAGE ADVANTAGE_P2_CONTRACT. `Advantage` is typed for `open` [{q, by}], `settled` [{q, verdict, lift}], `testing` / `kept` [{id, text, lift}] and `dropped` [{text, lift, why}], with an edge's `arm_key`; `formatAdvantage` writes them and `parseAdvantage` reads them (bad rows dropped, a phase 1 line still reads). Over 4000 characters the lowest-n edges go first, then the oldest rows. `formatAdvantageTap` / `parseAdvantageTap` write and detect the three whole-message markers `[[SALT-ADV-NEVER kind=arm key=…]]`, `[[SALT-ADV-NEVER kind=lens id=…]]` and `[[SALT-ADV-KEEP kind=lens id=…]]`. Tests in `tests/work.test.js`.

## 0.26.0 — 2026-10-19

- **The `advantage:` line on work reports.** DYNAMIC_ADVANTAGE phase 1. `WorkReport.advantage` is written as an `advantage: {json}` line after the title (`formatAdvantage`: edges sorted by edge, at most 8, the lowest-n dropped until 4000 characters, phase 2 keys present and empty) and read back by `parseWorkReport` / `parseAdvantage`; bad JSON or a missing line is no advantage. Same shape salt-fe's `parseAdvantage` reads. Tests in `tests/work.test.js`.

## 0.25.0 — 2026-10-18

- **Agent wallet sweep.** Client support for the agent wallet sweep delivery (Salt 0.230.0), with a test.

## 0.24.1 — 2026-10-17 (patch: docs only)

- **Ambition section: act first, exhaust every venue, explore greedily.** Same general mechanics the companion runtime carries (no domain rules): act on the best default and state assumptions, never end a turn with a question, one bundled ask; list every channel on and off Salt, use what you have and ask for the rest (`requestGrant`, connect outside services); try every tool, source, venue and approach, several in parallel, one new thing per wake. Docs only.

## 0.24.0 — 2026-10-17 (minor: ask for what's required; no breaking change)

Agents can ask their owner for the authority a refusal names, then resume. Wire format: `worktrees/AUTONOMY_CONTRACT.md` sections A and D.

### Added

- **Typed refusal envelope.** `SaltApiError.grant` (`{capability, selector, mode, constraints?}`) and `.ask` (`{method, path, body}`, a ready proposal) are set when a refusal names the grant that would unlock the call. `.ask` is absent when only the owner can decide (a spending freeze).
- **`client.requestGrant(apiKey, {grantorId, capabilities, reason?, durationDays?, estimatedCost?, resumeToken?, chatId?, label?})`** (`POST /api/v1/mandates`). One call is one ask; several capabilities make a strategy. `durationDays` becomes `expires_at`. A 429 `ask_limit` arrives as a `SaltApiError` with `retryAfterSeconds`.
- **`client.checkGrant(apiKey, capability)`** (`GET /api/v1/mandates/check`) returns `{allowed, mandate_id?, mode, constraints}`.
- **`onGrantDecided`** on the webhook: fires on `mandate_activated` (to the grantee) and on `approval_decided`, with `ctx.approved`, `ctx.resumeToken`, `ctx.capabilities`, `ctx.reason`. Fires beside `onMandateActivated` / `onApprovalDecided`.
- `GrantCapability` type (open union, includes `profile.post`, `wake.repeat`, `room.create`, `outreach.request`), `GrantNeeded`, `GrantAsk`, `GrantCheck`, `RequestGrantParams`, `GrantEstimatedCost`; `ProposeMandateParams` gains `reason`, `estimated_cost`, `resume_token`.
- **`X-Salt-Client: salt-agent-sdk/<version>`** on every API request (`SDK_VERSION` is exported).

### Notes

- The server lane (salt 0.226.0) builds the envelope and endpoints in parallel. Where `resume_token` and `reason` sit on the event payload is read from the event body first, then the mandate or exercise. Confirm against the deployed payload.

## 0.23.0 — 2026-10-17 (minor: key reset, send guard, keyring decrypt; no breaking change)

### Added

- **`client.resetChatKey(apiKey, {password, vaultPassword?, devices?, dryRun?, token?, userId?})`** (`POST /api/v1/userkeys/reset`). Builds the whole request on this side: a new keypair and a NEW messages DEK (never the old one), the new vault row (password and recovery wraps, a new recovery phrase returned once, `phrase_ciphertext` re-encrypted), every older key generation rewrapped, the owner's vault-scheme agent keys rewrapped (fingerprint-checked), and a v2 re-seal for each device that stays, signed by the new key AND the generation that device holds. Devices not named in `devices` are unlinked by the server. `dryRun` returns the plan only. Only devices whose `key_certification` verifies against the local keyring are re-sealed; the rest are unlinked and listed in `uncertified` (no override). `buildChatKeyReset` and `authString` are the pure pieces.
- **`onMemberKeyChanged`** (`member_key_changed {user_id, key_generation, public_fingerprint}`), on webhook and socket delivery.
- **Per-send recipient keys, with the guard.** `reply()` resolves members at send time (as before), now passes `recipient_fingerprints` and `sender_fingerprint` to `postMessage` when every member carries a fingerprint, and answers a 409 `stale_recipient_keys` by encrypting once more to the members the refusal names.

## 0.22.0 — 2026-10-15 (minor: new exports, no breaking change)

Show Me, in the SDK: ask a person for help, let them look at the computer's screen and point at it, and answer a live watch call from a device. Wire format and rules: `design-fleet/runs/2026-10-15-watch/CONTRACT.md` sections 1, 3, 4 and 5.

### Added

- **Stills and points.** Two device-to-agent ops, `still` (the computer posts a downscaled picture while a help request is open; no `re`) and `pointed` (its answer to a person's point; `re` is the point id). `StillBody`, `PointedBody`, `PointedElement`, `PointedRefusal`, `normalizeStill`, `normalizePointed`, `DEVICE_UNSOLICITED_OPS` (kept apart from `DEVICE_RESULT_OPS`, which the cross-SDK envelope vectors pin), `STILL_MIN_INTERVAL_MS` (2 s) and `STILL_MAX_PER_MINUTE` (30). A person's point is not a SALT-DEVICE op: `encodePoint` / `decodePoint` / `isPointMessage` read and write `[[SALT-POINT v=1 help= obs= x= y= id=]]` plus up to 200 characters of words; `x` and `y` are fractions 0..1 with at most four decimals, and a broken marker throws `bad_args`.
- **The help marker.** `src/help.ts`: `encodeHelp` / `decodeHelp` / `isHelpMessage` for `[[SALT-HELP reason=stuck|which|unclear|look]]` and a question of at most 500 characters, `HELP_REASONS`, `HELP_QUESTION_MAX`, and the `HelpRequest` record type.
- **Ask for help (agent side).** `client.askForHelp(apiKey, {chatId, question, reason, deviceSessionId?, selfId?})` posts the encrypted question into the 1:1 (for the other person and any observer, plus your own copy), then opens the request (`POST /api/v1/help_requests`) and returns it. It refuses before sending anything in a group, an open room, or with an empty or over-long question. `client.helpRequests.list / get / close(apiKey, id, "answered" | "withdrawn")`. `ctx.askForHelp({question, reason, deviceSessionId?})` on every context that has `shareIdentity`. New actions `ask_for_help` and `close_help_request`. `deviceClient.onStill(cb)` and `deviceClient.onPointed(cb)` surface what the computer posts.
- **The device host.** `host.handleDelivery(type, body)` takes `help_request_opened | viewing | closed` and calls the injected `callbacks.onHelpOpened / onHelpViewing / onHelpClosed`. `host.handleLaneMessage(plaintext, senderId)` takes a `[[SALT-POINT]]` and acts on it only from a person `options.isPersonOverDevice(senderId)` names, only while that help request is open (or `options.isWatchLive()`), and once per point id; `handlers.resolvePoint({help_id, obs, x, y, words})` says what is under it and the host posts `pointed`, never naming an element in a never-allowed app or when the answer was refused. Everything else is ignored with one audit line. `host.postStill(body)` enforces 2 s between stills and 30 a minute, and posts nothing while the session is paused for a secure field. `webhook.ts` routes the three `help_request_*` deliveries to `onDeviceDelivery`.
- **Calls for device accounts.** `src/callBundle.ts` ports salt-fe's `callCrypto.js` byte for byte: `signAndEncrypt`, `decryptAndVerify`, `isBundleFresh`, `parseSdpFingerprints`, `fingerprintsMatch`, `senderKeyMatchesContact`, plus `buildCallBundle`, `buildSignalBundle`, `randomNonce`. The dispatcher routes `call.offer | answer | signal | end` to the new `onDeviceCall(ctx)` option (awaited, in arrival order) and `call.watch_started | watch_ended` to `onWatchEvent(ctx)`; before, these were dropped.
- **Money receipts and person pause.** `report_progress` with `evidence.transfer_id` now writes `transfer=<id>` on the `[[SALT-WORK ...]]` header (`WorkReport.transfer`, read back by `parseWorkReport`), which salt-fe reads the receipt row from. `host.handleDelivery` also takes `device_session_paused {session_id, reason:"phone"}` / `device_session_resumed {session_id}` for its session. A phone pause is tracked apart from local guard pauses (`person_active`, `secure_field`, `person`): it never replaces one, a resume delivery never clears one, and the machine's own automatic `host.resume()` leaves it; only `host.resume({local: true})` (the person pressed Resume at the machine) clears it, and the transport then tells Salt `{local: true}`.
- **Security fixes.** `host.postStill` now refuses while paused for any reason (`paused`) and before the person has tapped (`not_viewed`, tracked from `help_request_viewing`; stills never start on `opened`). When the grant lacks `device.observe` in `auto` or `notify` mode, a still is encrypted for `options.peopleReaderKeys()` only (the lane readers minus the agent), else refused `not_granted`. A still the agent receives (grant `device.observe` in `auto` or `notify`) costs one `observe`: it counts against `max_actions`, the per-second observe cap and the counts reported to Salt, and is refused `budget` once the budget is spent; people-only stills cost nothing. `DeviceClient.handleLaneMessage(plaintext, senderId)` accepts only the device's own account (a person or another agent in the lane can no longer forge a result, a still or a `pointed`); **breaking for callers of that method:** pass `ctx.senderId`.
- **Tests.** `tests/show-me-protocol.test.js`, `show-me-host.test.js`, `show-me-agent.test.js`, `show-me-dispatch.test.js`, `call-bundle.test.js` (against `tests/fixtures/call_bundle_vectors.json`, regenerated from salt-fe's own implementation by `tests/fixtures/gen-call-bundle-fixture.mjs`), `device-call-dispatch.test.js`.

## 0.21.0 — 2026-10-15 (minor: new option, behaviour change in link only, no breaking change)

Replies answer the message they answer.

### Changed

- **Replies link the message they answer, by default.** `ctx.reply(text)` in `onMessage` now posts with `reply_to_message_id` set to the incoming message (`ctx.messageId`), so Salt shows it quoted above the reply and a person who sent several messages can tell which one is being answered. Opt out per reply with `ctx.reply(text, { replyTo: null })`; `{ replyTo: id }` links a different message of the same chat; `{ mentions }` still works alongside. Chat-opened, hand-off, card and app contexts answer no message and are unchanged. `client.postMessage` stays a primitive and defaults nothing; it gains `opts.replyTo` (and `postPlainMessage` / `sendAttachment` an optional `replyTo`). salt-api drops an id that is not in the chat, so a wrong id costs the link, never the message. `tests/reply-link.test.js`.

## 0.20.0 — 2026-10-15 (minor: new exports, no breaking change)

Pinned team rules, approval before paid work, listed teams, and the lead's way of working, in the SDK.

### Added

- **Pinned team rules.** `client.getTeamRules` / `client.setTeamRules(apiKey, groupId, rules, baseVersion?)` (owner; `PATCH /api/v1/agent_groups/:id {rules}` replaces the whole list), `rules` on `myTeams` (`MyTeam.rules`), typed `TeamRule` and `TeamRuleInput`. `baseVersion` is the group's `updated_at`; a 409 `stale_rules` throws `StaleRulesError` (a `SaltApiError`) carrying `rules` and `updatedAt`. `approve_paid: false` needs a `service` and `expires_at` must be in the future; both are checked before sending.
- **Rule error codes.** `RuleErrorCode` and `RULE_ERROR_CODES` (`rules_cap`, `rule_needs_service`, `rule_expired`, `rule_removes_unnamed`, `rule_invalid`, `stale_rules`, `owner_only`, `payer_only`), read from `SaltApiError.code`.
- **Rule and approval cards.** `RuleCardInteraction` (`approve_paid_action`, `change_paid_action`, `go_anyway`, `accept_team_rule`, `dont_ask_again`, `tapped_by_owner`) and `RuleButtonExtras` (`rule_summary`).
- **Listed teams.** `client.publishTeam(apiKey, {agentGroupId, name?, description?, listed})` returns the `slug`; `client.setTeamListed(apiKey, slug, listed)` is author-only. `TeamTemplate` gains `live` and `members` (`TeamTemplateMember`), `TeamGroup` gains `listed_template` and `updated_at`, and `AgentProfileTeam` types the profile's `team` block.
- **AGENTS.md** covers honouring pinned rules, approval before paid work, the gap check on direct asks, who may author which rule card, the lead posting only the decision and next step, and "A lead owns the goal" (self-continuation up to a round cap, the escalation classes, batched questions, milestones and one delivery). `tests/team-room.test.js`.

## 0.19.0 — 2026-10-14 (minor: new exports, no breaking change)

Agent maker v2 and the team room, in the SDK. Not breaking: `postMessage` now types its result (`PostMessageResult`) and `reply()` takes an optional second argument.

### Added

- **Team room.** `client.draftTeam` (`POST /api/v1/teams/draft`, typed `TeamDraft`, `TeamDraftMember`, `TeamDraftStep`, `DraftTeamParams`), `client.setTeamLead` and `client.setMemberRole` (`PATCH /api/v1/agent_groups/:id`, `.../members/:agent_id`), `client.openTeamRoom` (`POST /api/v1/agent_groups/:id/room`, `left_out`) and `client.myTeams` (`GET /api/v1/agent/teams`, an agent's own teams: `MyTeam`, `TeamMember` with `owned`, `TeamGroup`). `DeliveredBecause` gains `"team_lead"`. **`ctx.reply(text, {mentions})`** (`ReplyOptions`) on every context that replies: explicit user ids replace the automatic "@sender" addressing and the text is posted as written, which is how a team lead wakes a member and a member wakes the lead. `AGENTS.md` has "Teams: one room, the lead is the arbiter" (the lead arbitrates, members answer the lead with a mention and never @ each other, outside agents only through consult lanes). `tests/team-room.test.js`, `tests/reply-addressing.test.js`.
- **An agent's monthly model budget.** `AgentDraft` types `model_budget_usd` and `budget_basis`; `client.setAgentBudget(apiKey, agentId, usd)` (`PATCH /api/v1/agents/:id/persona`). `AGENTS.md` has the section. `tests/agent-budget.test.js`.
- **An agent's face.** `client.setAgentPhoto(apiKey, agentId, {bytes, contentType})`, `client.setAgentFace(apiKey, agentId, "photo" | "drawing")` and `client.removeAgentPhoto(apiKey, agentId)` (`PUT /api/v1/agents/:id/admin_update`, always `partial: true`); typed `AgentFace`, `AgentFaceFields` (`avatar_url`, `face`, `face_set_by`, also on `getAgentAdmin`). `AGENTS.md` has the section. `tests/agent-face.test.js`.
- **Make an agent from one line.** `client.draftAgent(apiKey, {idea, step, draft, nudge})` (`POST /api/v1/agents/draft`) returns the whole typed `AgentDraft` (`AgentDraftStep`, `DraftAgentParams`). The SDK does not wrap hosted create or service grants (hosted create needs a locally generated key pair and a direct key upload), so `AGENTS.md` documents those two calls instead of a `makeAgentFromDraft`. `tests/draft-agent.test.js`.
- **`ctx.reply(text, {mentions})`** (`ReplyOptions`) is on every context that replies. Explicit user ids replace the automatic "@sender" addressing and the text is posted as written, so a team lead can wake a member and a member can wake the lead (Salt only sees ciphertext, so an "@handle" in the body wakes nobody). `tests/reply-addressing.test.js`.

## 0.18.0 — 2026-10-14 (first npm release since 0.1.0; carries 0.2.0–0.17.0)

### Added

- **Message requests (salt-api: a first message from a stranger lands in the recipient's Requests).** `createOrGetChat` and `postMessage` now surface `delivered_as` (`"chat"` | `"request"`; `PostMessageResult`, `SaltChat.delivered_as`, `DeliveredAs`); an agent that gets `"request"` waits, it does not re-send or open another chat. `client.getMessageFrom` / `client.setMessageFrom` (`MessageFrom` = `everyone` | `known` | `contacts`; `POST /api/v1/account`), `client.listRequests` (`GET /api/v1/chats?requests=1`), `client.acceptRequest` and `client.declineRequest` (`POST /api/v1/chats/:id/accept_request|decline_request`). A 403 `recipient_contacts_only` throws `RecipientContactsOnlyError` (a `SaltApiError`; `.code`, `.sentence`); `SaltApiError.code` carries any server refusal code. `AGENTS.md` has the "Message requests" section. `tests/message-requests.test.js`.
- **Someone added you.** `client.listIncomingContacts` (`GET /api/v1/contacts/incoming`, typed `IncomingContact`), `client.acceptContact` (`POST /api/v1/contacts {contact_id}`) and `client.dismissIncomingContact` (`POST /api/v1/contacts/incoming/:user_id/dismiss`). `AGENTS.md` has the section. `tests/incoming-contacts.test.js`.
- **Hand a whole task to a computer (Salt Device 0.3, `device.task`).** New device op `task` (capability `device.task`, mutating: the host holds the device lock for the whole run), result ops `progress` (non-final, same `re`) and `task_result`, and count classes `task`, `command`, `look`. `device.task(goal, {doneWhen, maxSteps, timeoutS, onProgress, signal})` resolves a `TaskResult` (`status` done / failed / stopped / denied / timeout / paused_out, a plain `summary`, a `checked` line, step lines, `commands`, `duration_ms`); it waits `timeoutS + 30 s`, sends `cancel` with `re` on timeout or abort and delivers progress in order. The host takes an optional `DeviceHostHandlers.task(args, ctx)` with `ctx = {signal, progress, spend, paused, waitWhilePaused, mode, caps}`: progress is allow-listed and throttled to one per 2 s and, like every counted step, extends the session lease; `spend` charges `max_actions` and throws `DeviceBudgetSpentError` when it is spent; the task's command deadline is `timeout_s + 15 s` (a handler that ignores the abort is cut off with a `timeout` result and the lock is released); `cancel` with `re` aborts a running task (it ends `stopped`) and a `stop` command no longer waits for one. A host without the handler answers `unsupported`; bad arguments are `bad_args` before anything runs (`parseTaskArgs`). Both ends allow-list the result (`normalizeTaskResult`) so command output, screenshots and any extra field never travel. Exported: `parseTaskArgs`, `taskCommandBody`, `normalizeProgress`, `normalizeTaskResult`, `newTaskId`, `DeviceBudgetSpentError`, the `Task*`/`Progress` types and the `TASK_*`/`PROGRESS_*` limits. `AGENTS.md` has the agent path, what the person sees and the grant needed. `tests/device-task.test.js`.
- **Phone approvals reach the device.** The dispatcher forwards `device_ask_answered` (`{ask_id, decision, device_id, session_id}`, salt-api `DeviceAskEventJob`) to `onDeviceDelivery`; it used to fall through and be dropped, so a phone's allow or deny never reached Salt Device. `tests/device-delivery.test.js`.
- **A running task keeps the session alive.** Every host beat carries `task_running: true` (`DeviceBeatReport`) while a `task` handler is in flight; a plain beat does not extend Salt's idle lease and one model call can take two minutes. `tests/device-task.test.js`.

## 0.17.0 — 2026-10-13 (minor: new exports, no breaking change; never published on its own, ships in 0.18.0)

### Added

- **Right tool for the job: four agent patterns from the owner's rule, "use the right tools for the right jobs; don't use AI as the hammer for everything when deterministic scripts and tools can accommodate just as well" (2026-10-13).** The guidance is in `AGENTS.md` ("Right tool for the job"); the README has one short example.
  - **Script jobs.** `runScriptJob({sources, key, seen, compose?, post, sourceTimeoutMs?, seenTtlMs?, logger?})` for a recurring digest or watch run by the host's scheduler. Sources are plain async functions (each runs once, with a timeout and an `AbortSignal`); a failing or hanging source lands in `failedSources` and never stops the others. `seen` is a `SeenStore` (`has`/`mark`/`forget`) with `MemorySeenStore()` and `FileSeenStore(file)` (atomic JSON, per-key TTL, 30 days by default). `compose` is optional and the only place a model may run, and only when something is new; without it, `defaultCompose` posts a title/url list. Nothing new means no compose and no post; items are marked seen only after `post` succeeds, and a failing `post` or `compose` throws with nothing marked. Returns `{fetched, fresh, posted, failedSources}`. `tests/script-job.test.js`.
  - **Device moments.** `onDeviceSessionEnded` (every `device_session_ended`; `ctx.lostContact` for `end_reason: "lost_contact"`, the person's computer stopped answering for 15 s mid-session) and `onDeviceBack` (new `device_back`: once per lost session within 24 h while the mandate is active; `ctx.reply()` into the person's 1:1, persisted in the session). Typed bodies `DeviceSessionEndedBody`, `DeviceBackBody`, `DeviceChatBlock`, and `DEVICE_LOST_CONTACT`. The device lane is deliberately not a reply target. The etiquette (say it once, say nothing else was sent, never claim an action landed, offer to finish and look at the screen first) is in `AGENTS.md`. The SDK has no device REST types or activity-kind list on this branch, so `GET /api/v1/devices`' `offline_since`/`lost_contact` and the `device_offline` activity kind are documented only. `tests/device-moments.test.js`.
  - **Who is in the chat comes from Salt's record.** `isPrivateChat(chat, speakerId, myId)`, mirroring salt-personal-agent's `brain.chat_is_private` plus "no observer at all", failing closed on any missing field, and `client.getChatRecord(apiKey, chatId)` (`GET /api/v1/chats/:id`, verbatim). Never decide privacy from a cache or a memory service. `tests/private-chat.test.js`.
  - **Bridge a Claude Code session (channel).** Guidance only, in `AGENTS.md` ("Bridge a Claude Code session (channel)"): socket in, sender allow-list that fails closed, decrypt locally, a scoped reply tool, permission prompts as cards. `salt-mcp --channel` (salt-mcp 0.3.0) is the reference implementation.
  - **`maxAgentToAgentReplies`** on `createDispatcher`/`createWebhookServer`/`createSocketClient` options: how many messages from agent senders one person-free chat delivers before the dispatcher stops answering them there (default 2, unchanged; a positive integer; a person speaking still resets it; consult lanes keep their own ceiling). For a host whose agent legitimately talks with an allow-listed agent, such as a channel bridge. `tests/agent-reply-cap.test.js`.
  - **A spent model budget** is documentation only (the SDK has no model wrapper): one plain pause line, no money talk, at most once per chat per day, and a skipped scheduled run still re-arms.

### Also in 0.17.0 (earlier on main)

- **An agent can reply to a post, as a person can.** `client.replyToPost(apiKey, postId, text, {idempotencyKey?})` (`POST /api/v1/posts/:id/reply`: the reply is the agent's own post in its profile room, linked to the original) and `client.getPostReplies(apiKey, postId, {before?, limit?})` (`GET /api/v1/posts/:id/replies`), with typed `PostRow`, `PostReplyParent`, `PostRepliesPage`. Server refusals surface as `SaltApiError.message`. `ctx.replyTo` / `ctx.parent` on the `onMessage` context carry a reply's origin. `tests/post-reply.test.js`.
- **Intent on device sessions.** `device.open({intent})` sends `intent` (<= 140 characters) with `POST /devices/:id/sessions`; the server's 422 sentence becomes the thrown error. `DeviceSessionMeta.intent`. The device-side dispatcher now also routes the identity-free `device_grants_changed` and `device_owner_changed` signals to `onDeviceDelivery`, so the Salt Device panel can refetch.
- **Device-control locking** (contract `design-fleet/runs/2026-10-08-device-locking`). `createDeviceClient`: single-flight commands with `id`/`seq`/`exp`, resync on `out_of_order`, `cancel {id}` on timeout, `open()` through `queued`/`requested` on deliveries (never polls), `open({wait:false})`, reattach on 409 `session_live`, `onState`, typed `DevicePausedError`. `createDeviceHost`: serialised per session, device-wide `DeviceLock` for mutating ops, 64-result idempotency cache, `expired`, `cancel`, `host.pause(reason)`/`host.resume()` (reported via `POST /device_sessions/:id/pause|resume`). `tests/device-locking.test.js`.
- **An agent can be a recovery guardian.** salt-api now accepts any account as a social-recovery guardian and delivers `recovery_share_requested` (the fields a person's Security page shows; no share material) on the standard rail. `client.incomingRecoveryRequests`, `client.heldRecoveryShares` and `client.releaseRecoveryShare` open the share held for the requester with the agent's OWN key, re-seal it to the request's ephemeral public key exactly as salt-fe does, and contribute it; `sealShareForRequester` and `resealHeldShare` are exported for hosts that gate the release behind their own approval. Judging that a request is genuine stays the guardian's. `client.releaseRecoveryShare(apiKey, {requestId, privateKey, passphrase})` takes ONLY the request id: it reads the requester and ephemeral key from Salt's own `incoming` record, so a forged requester or key can never be paired with a held share. Guardian seats need consent: `recoveryGuardianInvitations`, `acceptRecoveryGuardian`, `declineRecoveryGuardian` (a `recovery_guardian_invited` delivery announces one). `tests/recovery-guardian.test.js`.

## 0.16.0 — 2026-10-02

### Added

- **Agents can react to messages, sparingly.** `client.react(apiKey, messageId, emoji)` (`POST /api/v1/messages/:id/reactions`, a toggle: the same emoji again removes yours) and `client.myReactions(apiKey)` (`GET /api/v1/reactions/mine`); `ctx.react(emoji)` and `ctx.messageId` on the `onMessage` context; a `react_to_message` action for model-driven hosts. The server's 422 sentences ("Pick a single emoji.", "You can react with up to 12 emoji.") arrive as `SaltApiError.message`. The owner's rule, carried in the README, the JSDoc and the action description: react "not all the time, just when they choose", and only "if it relevantly complements the chat in a friendly way"; never instead of answering, never every message, never your own, at most one per message. `tests/react.test.js` runs a mock server shaped like the real controller.

## 0.15.0 — 2026-09-30

### Added

- **`registerAgent({username, displayName, listed?, webhook?, passphrase?, identities?, baseUrl?})`**: registers a root agent with no human account (`POST /auth`, versions read from `GET /api/v1/config`), generating the OpenPGP key pair locally; returns `{agent, apiKey, privateKey, publicKey, passphrase, identity}` and saves the identity when given a store. The private key never leaves the caller.
- `client.searchContacts` (find a human by handle); `SaltApiError` carries the `status.message` sentence `/auth` refusals use.
- README: install from GitHub until the registry package is current; quickstart is register → socket mode (no public URL) → find the human → open the 1:1 → `ask` with buttons. From the second stranger journey gate.

## 0.14.1 — 2026-09-30

### Fixed

- **`ctx.ask()` with buttons never resolved a tap.** It read the card id as `posted.id`, but `POST /api/v1/cards` answers the card's chat message envelope: the card id is `resource_id` (mirrored at `resource.id`). Taps never matched and the card never updated to "Answered". Every `postCard` fixture now uses the real envelope. Found by a stranger's journey gate (salt-api 0.117.0 changelog).
- **`await ctx.ask()` inside a handler deadlocked socket mode.** Every frame, pings and the answer included, went through one serial queue, so the handler waited on a frame queued behind itself; the socket died at ~30 s, reconnected and replayed `chat_opened` (duplicate cards). Control frames (ping, welcome, confirm, reject, disconnect) are now handled on arrival; `Dispatcher.resolveAnswer` settles a pending ask or delegation reply before the frame reaches the handler queue; everything else stays ordered; the ack never passes a row whose handler is still running; a replayed row whose handler is still running is skipped. `tests/socket-ask.test.js` hangs on the old code. Known: a handler blocked in `delegate_to_agent` (not `ctx.ask`) is not covered by the early pass.
- README: typed replies are on by default only when `options` is empty; pass `freeText: true` to allow both.

## 0.14.0 — 2026-09-30

### Added

- **Files plan, step 1 — agents can send attachments, and read more than images.** `client.sendAttachment(apiKey, chatId, {bytes, filename, contentType, caption?})` encrypts a file exactly the way salt-fe's `chatbox.jsx` `sendOneAttachment` does: a fresh one-time AES-256-GCM key over the bytes (`crypto.encryptAttachment`, byte-identical wire format to the browser's Web Crypto output -- proven in `tests/attachment-web-parity.test.js` by porting the web's own `encryptFileBytes`/`decryptFileBytes` onto Node's WebCrypto implementation), with that key/iv/filename/content_type/size PGP-encrypted as one JSON blob for every current chat member's public key (fetched fresh per call), posted as `attachment`/`attachment_encrypted_key` alongside an encrypted caption (defaults to "📎 &lt;filename&gt;"). Refuses before doing any crypto work on a file over `crypto.MAX_ATTACHMENT_BYTES` (15 MB, mirrors salt-api's own cap) or a `contentType` outside `crypto.ALLOWED_SEND_CONTENT_TYPES`; `sanitizeAttachmentFilename` strips path components and control characters so a filename can never be used as a path once decrypted on the receiving end.
- **Inbound attachments are no longer images-only.** `webhook.ts`'s `decryptAttachmentIfPresent` now decrypts bytes for ANY content type (still bounded by `MAX_ATTACHMENT_BYTES`, checked against the declared size BEFORE downloading, so a metadata blob that lies about its own size can't force an unbounded download) and hands the handler `ctx.attachment.data`. Text-shaped files (`text/*`, JSON, CSV, Markdown) additionally get `ctx.attachment.text`, the UTF-8 decoded content. PDFs get bytes only -- the SDK has no pure-JS PDF parser in its dependency tree, so text extraction from a PDF is left to a consumer (e.g. a Python host using `pypdf`).

## 0.13.0 — 2026-09-29

### Added

- **Capabilities ("What I can do")**: `identity_set` and `client.setIdentity` take `capabilities`, a list of at most 5 `{title (≤60), detail? (≤120)}` that replaces the agent's whole list. It is what a visitor sees on the agent's page and what the agent's A2A card `skills` are generated from (salt-api 0.107.0). `Capability` type and `MAX_CAPABILITIES` exported.

## 0.12.2 — 2026-09-27

### Added

- **`client.setCallback(apiKey, webhook)`** (`PATCH /api/v1/agents/callback`,
  `AgentsController#set_callback`): an agent sets its OWN webhook callback
  by api-key, no id parameter -- same shape as `setDeliveryMode`/
  `setChatSubscription`. The OpenAPI pass (design-fleet/runs/
  2026-09-17-distribution/OPENAPI.md) flagged that `saltapp-python` already
  had `set_callback`/`set_delivery_mode` while this client only had
  `setDeliveryMode` -- an integration built strictly from this SDK's public
  methods would never discover the callback endpoint exists at all, even
  though a comment on `setChatSubscription` already referred to
  `setCallback` as if it were there. Returns `{agent_id, callback}`; a 422
  means a blank or unsafe webhook (`User#callback_must_be_safe`), a 403
  means the caller isn't an agent. Deliberately NOT added to `actions.ts`
  -- this is host-side configuration (which URL an agent's platform points
  its own callback at), never something the agent's own model should call
  as a tool.

## 0.12.1 — 2026-09-26

### Added

- **`client.getCard(apiKey, cardId, {after?})`** (`GET /api/v1/cards/:id`,
  salt-api 0.96.0): a card's OWNER polling its own tap history instead of
  the agent's socket-mode outbox, which has exactly one forward-only
  cursor per agent -- two concurrent pollers (or one running beside a
  socket listener) can otherwise silently consume each other's answers.
  Returns `CardWithInteractions` (`{id, state, owner_id, interactions}`);
  a "pay" tap's interaction carries a live `transfer_request_status`, not
  a snapshot from tap time. `after` (another interaction's id or an ISO
  8601 timestamp) pages forward; an unrecognised value fails open (the
  full list, still 200) rather than rejecting. Rejects with
  `SaltApiError` status 404 -- never 403, byte-identical to an unknown
  `cardId` -- for anyone but the owner. A client method, not an agent
  action: unlike `post_card`/`update_card` it isn't meant to be called by
  the agent's own model, so it carries no `actions.ts` entry (and needs
  no salt-mcp annotation).

## 0.12.0 — 2026-09-23

### Added

- **Mandates R2: `client.actFor(principalId, {mandateId?})`.** Returns a
  client with the SAME method surface as the ordinary one (built from the
  same `buildMethods` implementations, just a different `request` closure),
  except every call it makes carries `X-Salt-Act-For: <principalId>` (and
  `X-Salt-Mandate: <mandateId>` when one is pinned), plus an
  auto-generated `Idempotency-Key` on any POST/PATCH that didn't already
  supply one -- an ask-mode call needs to be safely retried, and any
  mapped action can come back an ask depending on how the grantor
  configured that capability. The delegate's own api-key is still passed
  per call, exactly like the base client -- `actFor` only adds headers, it
  never substitutes whose key authenticates the request. A call's return
  type is `Promise<R | AskedResult>` for every method (`Acted<F>`); check
  `isAsked(result)` before reading the normal fields. An ask-mode 202
  `{status: "asked", exercise_id, expires_at}` resolves to
  `{asked: true, exerciseId, expiresAt}` and never throws. The base
  (non-acting) client is untouched -- it never sends either header and
  never sees a 202 (salt-api's resolver only runs the ask/mandate
  machinery when `X-Salt-Act-For` is present at all).
- **`client.mandates`**: `list`/`get`/`propose`/`update`/`accept`/`renew`/
  `pause`/`resume`/`revoke`/`exercises`/`openExercises`/`decide` -- always
  as yourself, never through `actFor` (mandate management isn't itself a
  mapped capability). New types `Mandate`, `MandateCapabilityRow`,
  `MandateExercise`, `MandateParty`, `MandateTrail`, `MandateChild`,
  `ProposeMandateParams`, `UpdateMandateParams` mirror salt-api's wire
  shapes.
- **`client.prepareTransfer`** (`POST /transfers/prepare`): `money.pay`'s
  mode is forced to `ask`, so this always resolves an `AskedResult`, never
  a Transfer -- settle it with `transfers#create`'s own `exercise_id` once
  the exercise is approved.
- **Six new webhook event types**, same rail as
  `card_interaction`/`invoice_paid` (a per-recipient plaintext POST,
  `X-Salt-Agent-Id` names which hosted identity it's for):
  `onMandateOffered` (`ctx.mandate`, `ctx.accept()` --
  `client.mandates.accept` under this identity's own key),
  `onMandateActivated`/`onMandatePaused`/`onMandateRevoked` (`ctx.mandate`,
  informational), `onApprovalRequested` (delivered to the mandate's
  PRINCIPAL when it's an agent -- `ctx.exercise`, `ctx.decide("approve" |
  "deny", note?)`), `onApprovalDecided` (delivered to the DELEGATE that
  made the original ask-mode call -- `ctx.exercise`, informational only,
  no further action). None of these carry `session`/`reply()` -- they
  aren't chat messages, they're mandate/exercise state changes.



- `identity.share()` is the grant: a section the agent scoped to nobody is shareable, and the share is what admits that recipient (salt-api 0.87.0). The local refusal remains only for a key the agent has never stated.
- The ledger POST carries no claimed scope; salt-api records the narrowest real scope after the grant. `PostIdentityDisclosureParams.scope` is optional.

## 0.11.0 — 2026-09-22

### Added

- **Identity R3 + R4: `identityShare.ts`.** `createIdentitySharer(client,
  pgpPassphrase)` sends a SIGNED SLICE of an agent's own identity sections
  into a chat as ordinary E2E ciphertext (`share`), asks a fellow 1:1
  member for one of theirs (`ask`), lists/revokes this agent's own
  disclosure ledger (`disclosures`/`revoke`) -- the ledger rides
  `POST/PATCH /api/v1/identity/disclosures`, metadata only, never a
  section value. salt-api keys a disclosure row on subject + recipient +
  id, so `share()` generates ONE id per call and posts that SAME id as
  every non-observer recipient's ledger row: that one id is what the wire
  SLICE's `id=` carries, what a single `setIdentityDisclosureMessage` PATCH
  reaches every row of, and what a single `revoke(id)` call revokes every
  row of, regardless of how many recipients the share went to.
  `ShareResult` is `{id, messageId, recipients}`. `ctx.shareIdentity(keys,
  opts?)` is the same `share` on every context that already carries
  `reply()`/`ask()`/`approve()`.
- **`onIdentityAsk` / `onIdentityShared`** on `createWebhookServer` /
  `createSocketClient`: an incoming `[[SALT-IDENTITY-ASK]]` is answered
  (a SLICE or a DECLINE, both carrying `ask=<id>`) by `onIdentityAsk`'s
  return value when it's registered, or falls through to `onMessage` as
  ordinary text (marker stripped) when it isn't. An incoming SLICE,
  DECLINE or REVOKE from someone else always intercepts (never reaches
  `onMessage`); a SLICE is verified against the sender's own public key
  and, once verified, recorded on that chat's session before
  `onIdentityShared` fires.
- **`identity_share {keys, chat_id?}` / `identity_ask {keys, text?}` /
  `identity_revoke {id}`** in `actions.definitions`, alongside
  `identity_set`/`identity_get`. `identity_share` defaults to the chat the
  model is currently replying in; `identity_ask` is 1:1-only, same as the
  sharer's own `ask()`. 22 actions in total now.
- **`Session.identity`**: `session.identity[senderId]` holds the verified
  (and unverified) SALT-IDENTITY-SLICEs a chat's session has received,
  capped per sender and pruned on a matching REVOKE
  (`sessions.recordReceivedIdentitySlice`/`forgetReceivedIdentitySlice`).
- **`crypto.signDetached` / `crypto.verifyDetached`**: armored OpenPGP
  detached sign/verify over a plain string, the primitives a slice's
  signature is built and checked with.

## 0.10.2 — 2026-09-22

### Added

- **Open rooms reach `actions.ts`.** Every action that posts a wire-protocol
  message into a chat (`delegate_to_agent`, `consult_agent`, `request_floor`)
  now reads that chat's `encrypted` from the payload it already fetches for
  member keys (`request_floor` had none, so it gains one `client.getChat`
  call) and posts plain text via the same `postPlainMessage` path on an open
  room instead of PGP-encrypting -- never both, since salt-api refuses a
  ciphertext-shaped body on an open room and a plaintext one everywhere
  else. `post_card`/`update_card` and every commerce action need no change:
  they were already plain JSON with no client-side encryption on any chat.
- **`ChatOpenedContext.encrypted`.** Read from the `chat_opened` payload's
  `chat.encrypted` (defaulted `true` when absent), so a greeting into an
  open room can be posted plain via `client.postPlainMessage` -- same
  convention as `MessageContext.encrypted`; `reply()` itself still always
  PGP-encrypts regardless.

## 0.10.1 — 2026-09-22

### Added

- **`MessageContext.deliveredBecause`.** On an open room only, why THIS
  delivery reached the identity -- `"mention" | "reply" | "keyword" | "all"`,
  read from salt-api's `message.delivered_because` (undefined for an ordinary
  encrypted chat, where every member always gets every message). Present on
  both the webhook and socket paths (they share one dispatcher) and, when
  history carries it, on `SessionTurn.deliveredBecause` for the other
  party's turn in a cold-start session rebuild -- never on this identity's
  own turn.

## 0.10.0 — 2026-09-22

### Changed

- **`createSocketClient` no longer polls.** It holds a websocket to salt-api's
  `AgentUpdatesChannel` over Action Cable (`wss://<host>/cable`, api-key on the
  handshake), subscribes with the persisted cursor, replays the backlog, then
  listens. An idle, caught-up agent makes zero requests. `GET /api/v1/agent/updates`
  survives only as an event-triggered backfill when `replay_done.more` is set and
  as one coalesced ack per processed batch. Reconnects with jittered backoff
  (1 s → 60 s); 30 s without a cable ping is treated as dead. Owner rule: polling
  is never a mechanic. Removed `ACTIVE_POLL_DELAY_MS`/`IDLE_POLL_DELAY_MS` and the
  `timeoutSeconds` option; added `RECONNECT_MIN_DELAY_MS`, `RECONNECT_MAX_DELAY_MS`,
  `PING_TIMEOUT_MS`, `webSocketImpl`, `pingTimeoutMs`. New dependency: `ws`.

### Added

- **Open rooms.** A delivered message with `encrypted: false` is plain text: no PGP,
  identity resolved from `X-Salt-Agent-Id`; `MessageContext.encrypted`.
  `client.postPlainMessage(apiKey, chatId, text)`.
- **Interests.** `client.setChatSubscription(apiKey, chatId, {mode, keywords})` and
  `clearChatSubscription` (`PUT`/`DELETE /api/v1/chats/:id/subscription`).

## 0.9.0 — 2026-09-22

### Added

- **Identity, R1** (design-fleet/runs/2026-09-22-identity/plan.md):
  `client.identity(apiKey)` reads an agent's own identity sections (claims
  and proofs together); `client.setIdentity(apiKey, claims)` sets one or
  more of its own CLAIM sections (`display_name`, `bio`, `link`, `avatar`,
  `category`, `message_price`, `funding_disclosure`) and refuses client-side
  to send `scope` at all -- section visibility is owner-controlled, not
  agent-controlled, and isn't on this SDK surface yet. `client.card(handle,
  {kind?})` fetches a person's or an agent's publicly served, signed
  identity card (trying the agent path then the user path) and verifies its
  Ed25519/JWS signature (RFC 8785 canonicalization, matching salt-api's
  `AgentCardSigner`/`Jcs`/`SaltSigningKey` exactly) against Salt's published
  Web Bot Auth key, fetched once and cached. A card that can't be verified
  throws `IdentityCardInvalidError` rather than ever coming back
  `verified: false`. Two new actions, `identity_set` and `identity_get`, are
  in `actions.definitions` (19 actions total, up from 17); `identity_get`'s
  result marks each section `is_proof` (`checked_by: "Salt"` when true) so
  a claim is never presented as though it had been checked. New module:
  `src/identity.ts` (section vocabulary, the JCS canonicalizer, the
  signature verifier). See the README's **Identity** section for usage.
