# Detached task dispatch

Detached dispatch lets one OpenBitFun process submit work to another OpenBitFun process
without making the submitting process part of the execution topology. The
submitter can disconnect or exit after the target has durably acknowledged the
job.

This document defines the product boundary, workspace delivery contract, and
transport invariants. It complements
[`remote-workspace-transport.md`](remote-workspace-transport.md) and
[`peer-device-mode.md`](peer-device-mode.md); neither of those features is a
dispatch data plane.

## Ownership model

There are three roles:

- The **controller** selects a target, creates and claims a managed baseline
  worktree, submits a job, and observes it by cursor.
- The **target host** owns the job, worker process, local session, workspace
  lease, event log, permission mailbox, and terminal state.
- A **transport adapter** moves the same narrow JSON protocol over SSH or over
  OBP on OpenBitFun Link (the `dispatch_target_*` verbs, `dispatch_target_v1`).

Desktop (`dispatch_*` commands) and the CLI (`openbitfun dispatch outbound`) are
both controllers over the same Core controller. The account-device call and its
agent-identity translation are shared through `invoke_device_dispatch` /
`AccountRuntimeDeviceDispatchRpc`, so the two hosts cannot drift. OpenBitFun 2.0
has no relay transport: a device target that is not on Link (offline, or an
OpenBitFun 1.x device) answers `device_not_on_link: …`; the 1.x `host_invoke`
envelope over the relay RPC was removed.

The Agent reaches the same controller through the `detached-dispatch`
product-control provider on `feature.detached-dispatch` (`list-targets`,
`probe`, `submit`, `status`, `wait`, `result-summary`, `continue`, `append`,
`answer`, `sync-result`, `fetch-file`, `publish-branch`, `list-jobs`,
`cancel`). Both hosts bind it to Core's `execute_dispatch_control`, which
`openbitfun dispatch outbound` also uses; hosts supply only their account
session and SSH manager. `list-targets` returns every same-account device with
`isCurrentDevice` and the saved SSH targets, so the Agent never infers the
device count from Remote Connect status. `submit` accepts either a local Git
`workspacePath` or a target-resolved `source` (`workspace`, `remote`, or `job`
peer import on targets advertising `workspace_target_source_v1` /
`workspace_peer_import_v1`), and is refused inside a detached dispatch worker
so a job cannot fan out further dispatches. `fetch-file` streams remote job
files (including compiled binaries) chunk-by-chunk over `readFileChunk`
(`query_file_chunks_v1`) directly to a controller-local path with revision and
SHA-256 verification.

The controller is never a runtime or filesystem proxy for a non-local job. It
stores only an outbound observer record under
`~/.openbitfun/dispatch/outbound/`; it must not create the target session in the
controller's normal session store. A target session is an ordinary local
session on the target and can be resumed there.

The Relay is an opaque router. Device requests, Git bundle chunks, and responses
are encrypted with the account master key before the Relay receives them.
Relay storage is not used for repository contents.

## Workspace delivery

Dispatch workspace delivery is Git-only. The composer exposes the dispatch
picker only for a Git repository or managed worktree, and non-UI callers are
validated again by the controller. A caller cannot nominate an unrelated
directory on the target as the execution root. Target discovery exposes an SSH
connection's identity and display metadata, but does not turn its saved
`defaultWorkspace` into a Dispatch execution directory; every detached job gets
the managed target worktree described below.

### Controller baseline

After the target protocol is known to be compatible, the controller uses
`WorktreeService::create` to create a normal managed worktree at the selected
base revision (`HEAD` by default). The revision is resolved once to an
immutable commit before delivery. The worktree is job-scoped and receives the branch
`<branchPrefix>/dispatch/<jobId>`, where `branchPrefix` comes from the shared
worktree settings.

The outbound record persists the baseline worktree id and path, base commit,
branch, source repository identity, optional remote URL, and last synchronized
head. The worktree is claimed by `dispatch:<jobId>`, which exempts it from
automatic worktree retention while the outbound job still depends on it. Claim
cleanup is ordered: first release `dispatch:<jobId>`, then delete the outbound
record. If release fails, the record is retained so cleanup can be retried and
the claim cannot be orphaned. The worktree remains a normal managed worktree:
users can inspect it with ordinary Git tools, and the normal worktree retention
policy resumes after release.

If `includeUncommitted` is selected, the normal worktree copy-local-changes
path is used and Git-visible changes are committed inside the baseline
worktree. The user's checkout is never staged, committed, switched, reset, or
otherwise changed. Git-ignored runtime inputs such as local `.env` files and
build output are not delivery inputs.

### Controller preparation journal

Setup that can outlive one request is recorded before the outbound submit is
acknowledged. The controller keeps an owner-only crash journal at
`~/.openbitfun/dispatch/outbound/.preparations/<jobId>.json` and retains it through
the target's validated submit acknowledgement. Preparation, retry, and recovery
for the same job are serialized by one per-job run lock, so an expired-entry
recovery cannot race a live attempt.

Before creating the baseline claim, preparation records the stable project
workspace path that owns the worktree registry rather than relying on a linked
worktree path that may disappear. An expired preparation lease is necessary but
not sufficient for recovery to release `dispatch:<jobId>`: no durable outbound
record may own the same baseline. A matching outbound owner conservatively
keeps the claim, and an outbound-owner read error is treated as ambiguous and
also keeps it. Only an expired, provably unowned preparation may release its
claim; cleanup failures retain recoverable state for a later retry.

### Target repository and worktree

The controller resolves the repository remote URL when one exists and derives
a stable `repoKey`. The target keeps an owner-only bare repository cache at:

```text
~/.openbitfun/dispatch/repos/<repoKey>
```

`workspace-provision` creates or refreshes that repository, fetches its remote
without interactive credential prompts, and checks for the requested base
commit. When the commit is reachable, the target creates the job worktree and
branch at:

```text
~/.openbitfun/dispatch/worktrees/<repoKey>/<project>-<short job id>
```

(see "Workspace naming" below for how the leaf is derived)

If the target cannot reach the commit, it returns `needsBundle` and the commits
it already has. The controller then creates a Git bundle advertised by the
job's named branch, excluding known target tips where possible. Bundle upload
is bound to the job, size, and SHA-256; the target verifies the digest, runs
`git bundle verify`, imports the branch into the bare repository, and retries
provisioning. This covers unpushed commits and repositories with no usable
remote without requiring origin write access.

SSH carries large bundle bytes over the established SFTP channel. Account-device
delivery uses bounded base64 chunks inside the end-to-end encrypted
`HostInvoke` envelope. Both transports use the same provision, digest,
idempotency, branch, and target-path contract. Repository caches that are no
longer referenced are eligible for retention cleanup after 30 days.

## Synchronization semantics

The controller baseline and target worktree start at the same immutable base
commit. They are not a live shared directory: edits made later in the user's
checkout are unrelated to the running job, and target writes remain on the
job branch until the user requests synchronization.

The one-click synchronization operation is available while a job is running
and after it reaches a terminal state:

1. The target stages Git-visible changes in its job worktree and creates a
   commit when necessary.
2. The target validates that the worktree is still on the job's named branch.
   For the first synchronization, `knownHead` is the immutable `baseCommit`;
   afterward it is the last head successfully stored by the controller. The
   target accepts `knownHead` only when it resolves to a commit and is an
   ancestor of the current branch head.
3. The target creates an incremental Git bundle for
   `<knownHead>..<branch>` and reports its branch, head commit, commit count,
   changed-file list, size, and SHA-256.
4. The controller transfers and verifies the bundle, checks that its managed
   baseline is still on the same job branch, fetches the reported branch into
   the baseline repository, and advances the baseline worktree with
   `--ff-only`.
5. The outbound record stores the synchronized head and the transfer artifact
   is removed only after that advance succeeds.

Each controller-side synchronization invocation carries a fresh `operationId`,
and every poll for that invocation reuses it. This keeps a completed no-op
(`headCommit == knownHead`) idempotent for its current poll loop while still
letting a later click at the same head start a new check for work produced by a
still-running agent. A changed result remains cached until its head is
acknowledged, so a failed bundle transfer or local fast-forward can retry safely.

The user's checkout is never changed by synchronization. The baseline
worktree is the review boundary; the user can test there and then merge or
rebase the dispatch branch with ordinary Git tools. There is no path-overwrite
or conflict-resolution mode. If either worktree left the named job branch, or
if the baseline was deleted or gained divergent commits, synchronization fails
visibly instead of resetting or rewriting branch metadata. A checkpoint while
the job is running can collide with a transient Git or index lock held by the
worker; that failure is retryable, does not advance `knownHead`, and the same
synchronization request can be retried after the lock clears.

## Protocol

The target CLI owns transport-independent dispatch protocol version 6 and the
durable store; `DISPATCH_PROTOCOL_VERSION` in
`src/crates/services/services-core/src/dispatch_contract.rs` is the single
source, and the Web UI pins its copy against that file. Version 4 introduced
Git worktree delivery and is intentionally incompatible with targets that do
not implement it; version 5 adds the target-owned reasoning catalog and
per-turn preset selection (`reasoning_presets`). Each target must have a compatible runner before accepting a job.

Public job verbs are:

| Verb | Purpose |
| --- | --- |
| `probe` | Negotiate version/capabilities and inspect an optional target path. |
| `submit` | Durably create an idempotent job and detach its worker. |
| `status` | Read target state, event pages, completeness facts, and pending permissions. |
| `cancel` | Persist cancellation intent and stop the authenticated worker process group. |
| `list` | List durable target jobs. |
| `answer` | Resolve one persisted permission request for `remote` approval policy. |
| `append` | Queue an idempotent steering message for the active turn. |
| `continue` | Queue the next turn for a job whose previous turn has finished. |

Git delivery and synchronization use these internal data-plane verbs:

| Verb | Purpose |
| --- | --- |
| `workspace-provision` | Ensure the shared bare repository contains `baseCommit` and create the job branch and worktree, or return `needsBundle`. |
| `workspace-bundle-begin` | Bind an owner-only incoming bundle to its job, size, and SHA-256 and report the retained offset. |
| `workspace-bundle-chunk` | Append one bounded account-device bundle chunk at the expected offset. |
| `workspace-bundle-commit` | Verify and import the completed base bundle into the target repository. |
| `workspace-sync` | Commit target changes when needed and create the branch bundle returned to the controller. |
| `workspace-sync-chunk` | Read one bounded account-device result chunk. |

These verbs are not normal product commands. Account-device transport reserves
the corresponding `dispatch_target_workspace_*` names and routes them directly
to the target CLI before the attached Peer Host bridge.

Every compatible target advertises `workspace_git_worktree`,
`workspace_git_bundle_upload`, and `workspace_git_sync`. These are required
capabilities, not optional feature detection. `workspace_serialization`
continues to guarantee that workers sharing one canonical execution path are
locked correctly.

`dispatch_worker_cli_profile` is a required execution-safety capability. It
means every dispatch process selects `DeliveryProfile::Cli` before model/config
inspection can lazily initialize product-full tool state. Controllers must
check it both during target setup and immediately before submission; package
version equality is not evidence of this behavior. Version 6 adds the immutable
`productId` and `dataNamespace` handshake. A target with a different or missing
product identity is rejected before workspace preparation; protocol equality
cannot make two product data spaces compatible.

SSH model sync sends the controller's provider API models and their routing settings.
The controller checks explicit model channels against the target's
`model_channel_routing_v1` capability before writing the target configuration.

The manual target picker lists local execution and saved SSH hosts. Both the picker and submission probe the existing CLI. Install or upgrade the CLI on the target before dispatching. Agent tools can also submit to a same-account device.

Account-device transport wraps target verbs in names reserved for detached
dispatch, such as `dispatch_target_submit`. They are handled before the
attach-shaped Peer Host bridge and never acquire an attached-controller lease.
Conversely, controller-side commands such as `dispatch_submit` remain
local-only in every Peer Device Mode deny table. Disconnecting the last Peer
controller must not cancel or hide a detached dispatch job.

An account target must already have a compatible `openbitfun dispatch` runner. A
CLI daemon already satisfies this. The Desktop account host delegates to an
installed `openbitfun` binary (including a package-manager symlink); if none is
available, probe reports the missing runner and submission remains disabled
rather than falling back to local execution. Device dispatch never performs
SSH-style installation through the Relay.

## Cloud controller and superagent target capabilities

The account's cloud superagent (`openbitfun-superagent`, see
[unified-client-architecture.md](unified-client-architecture.md#the-cloud-superagent-node))
is a controller with no checkout and no local session store. It reaches targets
over the account's Link network with the `cloud-agent` OBP scope and speaks the
same target verbs, built from the shared wire DTOs
(`services-core::dispatch_contract::wire`, feature `dispatch-wire`). It keeps a
write-ahead ledger: a job id (deterministic per turn, tool call and target) is
recorded before the submit leaves, so a crash reconciles through `status` /
`list` instead of a second submit. Jobs for an offline device wait in that
ledger (the relay never queues) and are submitted once, with the same id, when
the device returns.

Because it has no baseline to push, the target resolves the source. Four
optional capabilities serve this; protocol version 6 is unchanged, none is
required of a target by an ordinary controller, and the cloud controller sends a
new field only after the target advertised it (target requests reject unknown
fields). The CLI dispatch probe advertises them (`DISPATCH_SUPERAGENT_TARGET_CAPABILITIES`),
`workspace_target_source_v1` only while the registry has the verb's row; a
desktop target delegates to its installed CLI.

| Capability | Adds |
| --- | --- |
| `workspace_target_source_v1` | Verb `dispatch_target_workspace_provision_source {protocolVersion, jobId, source, branch}` (registry row `HostControlPlane`, CLI handled). `source` is `{kind: "workspace", workspaceId, ref?}` (one of the target's own workspaces by fleet workspace id, looked up in its own catalog, never a path from the wire; `ref` defaults to `HEAD`, uncommitted changes excluded) or `{kind: "remote", remoteUrl, ref}` (fetched with the target's own credentials; credentials in the URL are stripped). The source is pinned to one commit and recorded per job, so every poll and retry provisions the same baseline; the existing worktree provisioning does the rest. `probe` also accepts `workspaceId` |
| `query_result_summary_v1` | `query` kind `resultSummary`: state, branch, base and head commits, commit count, uncommitted changes, `git diff --numstat` of the job worktree (50 files listed, the rest counted), timing, last error, and the job's last reply bounded to 16 KiB. Never file contents or event payloads |
| `status_summary_only_v1` | `status {summaryOnly: true}`: state and pending prompt summaries without the event log |
| `job_submitter_v1` | `submit {submitter}` (1-32 bytes of `[a-z0-9_-]`; the cloud controller sends `cloud`), and `list {submitter}` filters by it |
| `workspace_peer_import_v1` | Provision-source `source {kind: "job", jobId, sourceDeviceId, head?, branch?, baseCommit?}`: the job starts from another account device's job result (see "Peer branch import"). Advertised by the target's *host*, not by the runner |
| `workspace_publish_v1` | Verb `dispatch_target_workspace_publish {protocolVersion, jobId, remote?}` (registry row `HostControlPlane`, CLI handled; advertised only while the registry has the row): push a finished job's branch (see "Publish") |
| `user_question_mailbox_v1` | `submit {userQuestions: true}` opts a job into the question mailbox; `status` and `status {summaryOnly}` carry `pendingQuestions`, and `answer {jobId, requestId, answers}` answers one (see "Approval and supervision") |

The cloud controller submits with `approvalPolicy: auto` by default (full
access); the target refuses it with `superagent_auto_approval_refused` when its
user turned `superagent.allowAutoApproval` off, and refuses all new work with
`superagent_dispatch_disabled` when `superagent.acceptDispatch` is off. With
`remote`, prompts wait in the target's mailbox: the fleet digest carries them
(`answerRoute: "dispatch"`, the job id), the Inbox answers them on the owner with
`dispatch_target_answer`, and the agent may answer them itself
(`answeredBy: superagent`). The job appears in the target's fleet partition like
any session. Linux, macOS and Windows targets advertise `detached_worker`; a
target on any other OS omits it, and the cloud controller reports
`detached_worker_unsupported`.

### Detached runner per platform

Every hidden action (the turn worker and the workspace provision, bundle-commit
and sync actions) uses the same job directory, state files, leases and PID
marker on every platform. Only process containment differs:

- **Linux and macOS**: the spawner starts the action with `setsid`, so the
  identity-verified leader PID (its command line names `dispatch <action> --job
  <id>`) is also the process group that `cancel` signals with TERM, then KILL.
- **Windows**: the spawner starts the action hidden (`CREATE_NO_WINDOW`), in a
  new process group, and out of its own Job (`CREATE_BREAKAWAY_FROM_JOB`). When
  the host Job forbids breakaway, the action stays in it only if that Job does
  not terminate its members on close; otherwise the spawn fails loudly, because
  the worker could not outlive its host. Before publishing a PID, the action
  enrolls itself in a named Job Object derived from the data namespace, action
  and job id (`Global\`, falling back to `Local\`). A PID authenticates only
  while that live process is a member of the job's Job Object, so a recycled PID
  never matches. `cancel` verifies membership and calls `TerminateJobObject`,
  which stops the worker and every descendant that did not explicitly break
  away. The name disappears with the worker's handle, so a stale marker never
  authenticates leftover processes. A worker that cannot enroll settles its job
  as Failed instead of running unverifiable.

### Peer branch import

A `job` source names a job on another device of the account. The runner owns
the job store but holds no Link connection, so the target's host (desktop or
CLI) does the transfer, and only a host advertises the capability: it adds
`workspace_peer_import_v1` to its probe when its runner reports
`workspace_peer_bundle_v1`, and an older host passes that runner fact through
unchanged (a controller then never sends it a `job` source).

1. The host asks its runner to provision. Until the result was imported the
   runner answers `peerImport {sourceDeviceId, sourceJobId}` instead of a
   worktree; the host answers its caller `pending` and starts the transfer in
   the background (one per job; a failure is answered once, the next poll
   retries).
2. The host probes the source device (it must report
   `workspace_peer_bundle_v1`) and calls its `workspace-sync` with
   `fullHistory: true`: the source checkpoints the job worktree as a normal
   sync does and bundles the whole branch into a separate `export.bundle`, so
   an export and a controller's incremental result never replace each other
   (an export takes no `knownHead`). `workspace-sync-chunk {fullHistory}`
   reads it.
3. The host streams the bytes into its own runner through the existing
   `workspace-bundle-begin/chunk` (bound to the new job, size and SHA-256),
   hashing them on the way, then calls the runner-internal
   `peer-import-commit`. The runner verifies size, digest and `git bundle
   verify`, fetches the source branch into a clone of its own (one per source
   job, ref `refs/openbitfun/imports/<jobId>`), checks the reported head, and
   records the import (`peer-import.json`).
4. The next poll resolves the source from that record: the imported head is
   the pinned base, the job gets its own branch and worktree, and a given
   `head` must be contained in the import. The import is per job and
   immutable, like every other source.

The bundle is bounded (1 GiB) and stays inside the managed dispatch
directories on both devices; nothing touches either user's checkout.

### Publish

`dispatch_target_workspace_publish` pushes a job branch to the job
workspace's remote: for a job from one of the target's workspaces, that
checkout's remote (`origin` unless `remote` names another); for a job from a
remote URL or a controller's baseline, the URL it was provisioned from (only
`origin`); a peer-imported job has no remote on that device and is refused
with `no_publish_remote`. Publish only runs for a finished job, only for a
`<prefix>/dispatch/<id>` branch, and never forces: Git-visible changes are
committed first (as a sync does), the remote branch is read with `ls-remote`,
and a remote head that is not in the job's history fails with
`branch_diverged`. The push uses the device's own credentials and
non-interactive Git (`GIT_TERMINAL_PROMPT=0`), with a 45-second bound. The
answer reports what was pushed (`remote`, credential-free `remoteUrl`,
`branch`, `headCommit`, `commitCount`, `created`, `upToDate`,
`previousHead`, `committedChanges`), and the job log records a
`branchPublished` audit event. The superagent's `fleet_publish_branch` calls
it; under the default full access it runs without a confirmation card and
posts the result as a visible card.

## Conversation model

A dispatch session is a conversation, not a single exchange. One job owns one
target session, one worktree, and one append-only event log; each user message
is a turn inside it:

- while a turn is running, a message is an `append` that steers it;
- once it has finished, a message is a `continue` that queues the next turn.

`continue` rewinds only the job's run state to `queued` and clears the runtime
turn id, so a fresh detached worker picks it up. The worker restores the target
session rather than creating it, which is what gives the follow-up turn the
previous turns as context. Its `turnId` is caller-generated, so a retry after an
ambiguous response resolves to the same turn instead of starting a second one.

Because the event log is per job rather than per turn, the controller's cursor,
transcript cache, and projection are unchanged by follow-ups: the observer keeps
reading one growing transcript.

## Workspace naming

A target checkout lives at:

```text
~/.openbitfun/dispatch/worktrees/<repoKey>/<project>-<short job id>
```

`repoKey` groups every checkout of one source repository under its shared clone.
The leaf mirrors the local managed-worktree convention so a target directory is
recognizable rather than a bare job UUID. The project name is advisory input from
the controller: the target sanitizes it, falls back to the remote URL's basename
and then to a constant, and rejects anything that is not a single safe path
component — the path is never shaped by an untrusted string.

## Event and observer contract

The target event log is append-only within a retained window. A status response
reports:

- the next byte cursor;
- whether the requested cursor was reset;
- whether older history was truncated;
- how many oversized events were replaced by visible omission markers;
- whether the returned transcript can be considered complete.

Rotation and oversized events must never be represented as a complete
transcript. Multiple controllers may observe the same job because cursors are
per observer and the target has no controller lease. Explicitly listing jobs
for a selected target adopts observer-only routing records on that controller;
it does not copy sessions or acquire workspace/runtime ownership.

A cursor records how far into the event log an observer has read, not what it
drew, so a cursor on its own cannot restore a projection. The controller
therefore caches each observer's rendered transcript beside its outbound index,
one file per job, holding the projected turns together with the cursor that
produced them and the completeness facts that applied at that point. Storing
them in one document is what keeps them consistent: a restart resumes from the
cached cursor rather than any other stored one, because only that pair was
written together, and a truncated history stays marked as truncated. The cache
is versioned by the projection rules that wrote it, and anything missing,
corrupt, mismatched, or above the size ceiling replays the job from byte zero.
The controller stores the projection verbatim and never interprets it; caching
it creates no durable session and acquires no runtime ownership.

The controller also persists the projected session title and whether it came from
a target event or a manual rename. Submission titles in the outbound index are
fallback metadata; polling must not replace a later projected title. Manual names
win over replayed generated-title events. Transcript caches carry this metadata
with their cursor, and caches written before title projection replay once after
an upgrade to recover the title event. This changes controller presentation only;
it does not rename the target-owned job or session.

Target and outbound records are retained for 30 days after terminal state, as
are the cached transcripts, which are also dropped as soon as a projection is
deleted or archived. Garbage collection never removes queued or running jobs.
Target cleanup is limited to the job's managed worktree and private transfer
state; shared repository caches have their own last-used retention check. On
the controller, expiring an outbound record releases its baseline worktree
claim before normal worktree retention can consider that worktree.

## Approval and supervision

Every submit requires an explicit policy:

- `auto` uses the shared Runtime auto-approval metadata. It is the cloud
  superagent's default (see above).
- `reject-and-report` fails closed when confirmation is required.
- `remote` disables inherited auto-approval and supports remote permission
  decisions. The worker persists the safe presentation DTO, status exposes it,
  and `answer` records a user-sourced reply before execution resumes.

Permission responses and appended messages are target-owned mailboxes. They are
idempotent across controller retries and do not depend on the controller that
originally submitted the job.

User questions have their own mailbox (`user_question_mailbox_v1`). A
controller opts a job in with `submit {userQuestions: true}`, only after the
target advertised the capability; the cloud controller always does. For such
a job the worker declares interactive input available, so `AskUserQuestion`
waits instead of failing: the worker mirrors the Runtime's waiting questions
(the job session and its subagents) into `questions/pending/` with a
`questionPending` event, `status` and summary-only status carry
`pendingQuestions {requestId, sessionId, title, questions, registeredAtMs}`,
and `answer {jobId, requestId, answers}` (the Runtime's own answer shape:
question index to a label or a list of labels; `answers` replaces `reply`)
persists an idempotent answer that the worker hands to the Runtime, which
resumes the turn (`questionResolved`, outcome `answered`). A question the
Runtime stopped waiting on (its `user_question_timeout_secs` passed, or the
turn ended) settles as `expired` and refuses a late answer. Questions are
answered under any approval policy; they are not permissions. The fleet
digest carries them as `question` prompts with `answerRoute: "dispatch"`, so
the Inbox answers them on the owner with `dispatch_target_answer {answers}`,
and the superagent answers them with `fleet_job_answer {answers}`
(`answeredBy: superagent`). A job without the opt-in (every job of an older
controller) keeps the previous contract: interactive input is unavailable and
`AskUserQuestion` fails explicitly instead of waiting for an answer nobody can
deliver.

## Failure rules

- A missing or offline target fails submit; the Relay does not queue jobs.
- A target missing a required behavioral capability fails preflight before a
  durable job is created, even when its CLI package version matches.
- A missing or incompatible target CLI fails the probe before workspace provisioning.
- A lost submit response leaves `submission_unknown`; status or an idempotent
  retry reconciles the target's durable truth.
- A live PID that no longer matches the exact worker command is never signaled
  and settles the job failed instead of leaving an orphaned non-terminal job.
- A target restart after the Runtime accepted a turn does not replay the prompt,
  because replay could duplicate tool side effects. The native target session
  remains available for manual resume.
- Prompt and event pages remain below the smallest host transport envelope.
- Invalid repository keys, commit ids, branch names, bundle paths, offsets,
  sizes, digests, prerequisites, or Git verification results fail before job
  submission. No failure may redirect a transfer outside the managed dispatch
  directories or silently run against an unrelated target directory.
- A missing baseline worktree or rejected fast-forward leaves both Git histories
  intact and returns a visible synchronization error.

### Verifying an interrupted worker on Unix

Run `python3 src/apps/cli/tests/dispatch_worker_crash.py /path/to/openbitfun`
on the target. The fixture uses a temporary workspace and configuration, a
loopback model, and a separate CLI process for each controller operation.
It kills the identified worker while a read awaits approval and after a command
has written a ticket and returned its tool result. A fresh status request must
report the original job as failed and clear its pending approvals. Submitting
the same intent again must preserve the session and turn IDs and the ticket
count. Reconcile external effects before starting more work in that session.

### Target-owned file previews

Detached transcript file links and file-operation cards read through `dispatch query` with
`kind: "readFile"` and `filePath`. Both SSH and account-device controllers first require the
optional `query_file_content` capability; older targets keep their existing query and execution
paths and return an explicit update-or-sync instruction for file previews. This capability does
not change protocol version 6 or the required submission capabilities. The target resolves the
path inside the job workspace, checks canonical containment (including symlinks), and returns
UTF-8 text up to 4 MiB. The controller displays a read-only memory editor, never watches or
reads the target path on its own filesystem, and drops replies after a device-surface switch.
Images and downloads use the separate optional `query_file_chunks_v1` capability,
`kind: "readFileChunk"`, and `fileChunk: { offset, limit, expectedRevision? }`.
The target reads at most 256 KiB per request from the job's workspace or that
session's runtime output root. It returns base64 bytes, offset, size, MIME type,
and a revision derived from file metadata. Continuations require the first
revision; changed files fail instead of mixing versions. Controllers retry a
failed chunk at its existing offset, show supported images inline, and download
other binary outputs. Preview and download budgets are 12 MiB and 128 MiB.
This optional capability is not a new submission requirement and does not change
the protocol version. Older targets can still execute jobs and sync results.
Detached projections do
not expose controller-local snapshot rollback or message editing until a target-side history
mutation capability exists.
