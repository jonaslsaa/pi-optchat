# Storage

Profile data lives in `~/.optchat/profiles/<name>/` (override the root with `OPTCHAT_HOME`). The README has the table of what each path holds.

## Git checkpoints

Each profile folder is a local Git repository, committed after each turn (memory and config; not runs, HTML, or usage). It has no remote, so it is not a backup. To back up, copy the folder while Pi is closed.

Checkpoints ignore inherited Git routing such as `GIT_DIR`, `GIT_INDEX_FILE` and per-command `core.worktree`. Git checks repository ownership and resolves home-relative paths as usual. An attribute tree selected with `GIT_ATTR_SOURCE` or `attr.tree` is resolved in the profile repository. When Git cannot resolve `GIT_ATTR_SOURCE`, such as `HEAD` before the first commit, the checkpoint fails so selected filters cannot be silently skipped. Choose a tree that exists in the profile.

If a launcher replaces Git's global or system configuration or supplies per-command overrides, OptChat preserves the effective excludes, sparse checkout rules, file modes, symlinks, attributes, staging filters, line-ending policy and encoding checks. It also disables hooks and the file monitor for these checkpoints. Pi's environment stays unchanged.

When initializing a profile with a custom Git template (`GIT_TEMPLATE_DIR` or `init.templateDir`), OptChat copies regular `info/exclude`, `info/attributes` and `info/sparse-checkout` files and retains the template’s staging settings, including sparse checkout activation. OptChat leaves out hooks and repository redirects.

On a new profile, `git init` probes the filesystem and can write local settings such as `core.fileMode` that override a launcher’s global defaults. To control executable-bit tracking from the first checkpoint, set `core.fileMode` directly in the template config. OptChat installs that value after `git init`. For later checkpoints, set the desired value in the profile’s `.git/config`. Per-command overrides take precedence.

A template’s explicit `core.excludesFile` and `core.attributesFile` paths must name readable regular files at setup unless disabled with the null device. Keep each rule file at a stable, private location outside the profile and all Git worktrees. In a copy of the template, update the affected setting in its config to the new absolute path. Keeping the same setting preserves Git’s rule precedence. Moving exclusions to `info/exclude` changes their priority. Moving attributes to `info/attributes` can override a redaction filter in `.gitattributes`. Keep external files readable on every host that opens the profile. Git can silently skip a missing file.

Custom template directories must be readable and their config must be self-contained. Setup stops on `include` or `includeIf` because paths and conditions can change after installation. Git still evaluates includes in existing profiles and launcher settings.

Put unconditional rules directly in the template or supply the complete rules through the launcher’s Git configuration on every run. When moving a conditional setting, move its fallback too, in the same order. For example, a local `core.excludesFile` left in the template overrides the launcher’s global setting. Adjust relative include paths to the directory of the config that contains them. Before restarting, verify that Git loads the intended rules and applies the expected exclusions and attributes.

You can reach a profile through a directory alias, but the profile needs its own non-bare repository with a real `.git` directory. If Git points to another worktree, shares a common directory with another repository, or redirects checkpoint writes through linked metadata, OptChat reports a checkpoint error. Check the profile’s Git layout before retrying.

### Recovering an interrupted Git template installation

If `.git` contains `optchat-template.pending` or lacks `HEAD` after setup, close Pi and stop Git operations on the profile. Keep an untouched recovery copy, including `.git`, outside all worktrees. **Recover before rollback.** Older versions ignore the marker and can commit private files. Restoring exclusions cannot undo those commits.

- **Interrupted first initialization.** Only after confirming there is no history or staged work to preserve, move the entire incomplete `.git` outside all worktrees. Restore the intended launcher settings. If setup rejected a template, point `GIT_TEMPLATE_DIR` (or `init.templateDir` when `GIT_TEMPLATE_DIR` is unset) to the corrected copy. Verify that the selected directory and its rule files exist and are readable. Keep the recovery copy and restart the current version to initialize afresh.
- **Existing history.** Before running Git, restore the profile’s metadata and valid `.git/config` from a verified pre-interruption backup. The recovery copy may contain a broken config. Check for active Git processes and open handles before removing any confirmed stale `.git/config.lock` or `.git/HEAD.lock`.

With restored history, keep Pi closed and any marker in place until all checks pass.

1. Require a real `.git` directory. Reject symlinks and junctions directly inside it and recursively under `info`, `objects`, `refs`, `logs` and `reftable`. Only `.git/config` may link to a regular file inside that same `.git`.
2. Run `git rev-parse --absolute-git-dir --git-common-dir --show-toplevel --is-bare-repository` in the profile without inherited Git routing. Expect paths resolving to the profile’s `.git`, the same `.git`, the profile itself, then `false`.
3. Compare against the recovery copy. Recover any newer refs, objects and index state needed to preserve all history and staged changes. Verify nothing is missing.
4. Restore the template’s staging rules in `.git/info/exclude`, `.git/info/attributes`, `.git/info/sparse-checkout` and `.git/config`. Verify external rule files, exclusions, filters and sparse settings.

Only after these checks, remove `.git/optchat-template.pending` if present and restart Pi.

## Import generations

An import builds a new memory generation (`memories/<id>/`) and switches `active-memory.json` to it only when the whole tree is ready. Older generations are kept.

## The `Store` seam

Memory reaches disk through one seam, `Store` in `src/core/store.ts` (Pi's `FileStore` is in `src/store.ts`): the log, summary nodes, saved view and images, which is what would travel between machines. The saved view (`view.json`) holds the chat's view and the compactions' view, each with its batch state; an older one without the compactions' view refolds it from the chat's, once.

- Runs, recovery journals, imports and their pointer, usage, settings and `AGENTS.md` stay local files.
- Pi uses `FileStore` (the layout in the README). `pi-optchat/durable` has `SqliteStore`, for a Durable Object's SQLite ([durable.md](durable.md)). Another, such as Postgres, would implement the same few operations.
- Its lease (take, heartbeat, release) is optional: without one, OptChat keeps its machine-local profile lock.
- Import records (`imports/*.json`, the staging generations and the `active-memory.json` pointer) are per machine, so a second machine with the same `~/.claude` or Codex history on disk may offer those sessions for import again.

## Reading profiles from another app

`pi-optchat/files` lets another app on the same machine, such as a GUI, read profiles while Pi runs them, and change them. Only the holder of a profile's lock writes it, except AGENTS.md (Pi reads it fresh each turn): `updateConfig` takes the lock itself or goes through the Pi that holds it. It loads only Node at runtime. Like `./core`, it ships compiled; its declarations name pi-ai's types, so without pi-ai installed, use `skipLibCheck`.

- `dataHome()`, `listProfiles(home?)`, `profilePath(name, home?)`: the data directory (`OPTCHAT_HOME` or `~/.optchat`), its profiles, and one's directory. `home` defaults to `dataHome()`.
- `createProfile(name, home?)`: a new profile with the default config and AGENTS.md, as `/optchat profile` creates one. It throws if the profile exists or the name isn't valid.
- `loadConfig(profileDir)`: the profile's `ProfileConfig`: every setting in `SETTINGS` (label, description, range, default and when a change applies), the `compactor` and `subagent` models, and `main`, the main model last picked in Pi. `defaults` is a new profile's config. It throws on a file it can't read, such as one a newer OptChat wrote with a value this copy refuses.
- `updateConfig(profileDir, patch)`: changes settings and the `compactor` or `subagent` model (`{ provider, model, thinking }`), as `/optchat settings` does, and returns the config as it now is. While a Pi owns the profile, that Pi checks and applies the change at once; a model must be one it is logged in to (Pi's RPC `get_available_models` lists them). With no owner it writes config.json under the profile's lock, keeping keys it doesn't know, and can check a model's shape only. It throws the reason a change can't be made: a bad value, an unknown key, `main` (set it in Pi, for example RPC `set_model`, and Pi saves it), an import in progress, or an owner that takes no changes (`pi -p`).
- `readInstructions(profileDir)`, `saveInstructions(profileDir, text)`: the profile's AGENTS.md. A save applies from the next turn and to new subagents.
- `memoryDirectory(profileDir)`: the generation `active-memory.json` points at, or the profile itself.
- `readMemory(memoryDir)`: a closed `Memory` with history, view, zoom, search and images as the files are now. It creates no directory, builds no summary and takes no lock. A directory that doesn't exist reads as an empty memory. A line Pi is still writing is skipped; read again for later messages.
- `hasPendingReports(profileDir)`: whether Main has journaled reports to recover, including partial batches. It reads no memory and changes nothing. Main checks for reports already logged when it starts.
- `readRun(profileDir, id)` reads one run or throws. `placement(run)` says who owns it: `here`, `window` (an active connected window in another Pi process) or `machine` (a projection in `runs/remote/`, owned by `run.machine` even after it ends).
- `readRuns(profileDir)`: the profile's subagents and connected windows as Pi saved them (`RunInfo[]`: task, state, timestamps, parent, transcript path and so on). A record that can't be read is left out, and a profile without runs gives `[]`. Transcripts are Pi session files: `sessionFile` when the profile has one, and for a connected window running in its own Pi, `window.session` until the owner copies it to `sessionFile` when the window ends. Both are optional. A window with `window.after` shares that session with earlier conversations; its own messages are those with `timestamp >= after`.
- `readUsage(profileDir)`: the profile's usage ledger as it is on disk, `{ entries, warnings }`, each entry a `UsageEntry` (date, role, model, tokens and cost). It writes nothing; a record Pi is still writing is skipped, and `warnings` says how many lines can't be read. `selectUsage(entries, range, now?, session?)` picks a range of `USAGE_RANGES` (`This session` is the Pi session named, and nothing without one) and `summarizeUsage(entries)` sums it into a total and a row per role and model, and `cacheShare(usage)` is the percent of a total's input that was read from the cache: the same code `/optchat usage` shows its numbers with, so an app that uses them shows the same ones.
- `readLimits(profileDir)`: how much of a subscription's limits is used, as the provider said with its latest answer to this profile, or `undefined` when none was saved (or the file is not one). `Limits` is `{ at, limits, overage, refused? }`: each `Limit` is a window of `LIMIT_WINDOWS` (`5h`, `7d`, `overage`) with the share `used` (1 is all of it), when it `resets` and whether it is `reached`; `overage` says requests past a reached limit go through as extra usage; `refused` is when a request was last turned away for a rate limit (noted only on limits already saved), and is gone with the next answer. Dates are ISO. Only Anthropic says this, to a subscription's login, in the headers of each answer: the main chat's, a subagent's and the compactor's all save it. Only the Pi that holds the profile writes, so a chat in a connected window that runs in its own Pi saves nothing: the snapshot is then as old as the owner's latest answer. An API key gets no such headers, and Pi hands on none from OpenAI or Codex on its usual connection, so those save nothing. Only the latest is kept, so check `at` and `resets` before showing it as current.
- `readImage(memoryDir, name)`: one kept image, `{ mimeType, data }`, without reading the memory.
- `fingerprint(memoryDir)`: a string that changes whenever the memory does, so an app knows when to read it again.
- `profileOwner(profileDir)`: the Pi holding the profile, `{ profile, pid, host, cwd }`, or `undefined`. It asks the lock and never takes it. It rejects only when a holder is there but doesn't answer in 1.5 s, or describes itself another way: either way the profile is busy.

It can also reach a profile's subagents through the Pi that owns it, over that Pi's connected-window socket, as the user would from the Agents page:

- `generateWindowTitle(profileDir, id, { mode, previousTitle? })`: asks the owner to title a connected conversation with the profile's compactor, saving and returning `RunInfo.title`. Call `initial` after Pi has written the first user message (including images for vision models); it leaves an existing title alone. `regenerate` prioritizes the opener and recent user decisions, using assistant replies for context and the previous title for comparison (pass a manual name to override the saved one). Both modes include up to four images for vision models. Returns `undefined` without usable evidence or a title; a failed request rejects.
- `attachAgent(profileDir, id, onEvent, onDisconnect?)`: opens any subagent by its exact ID (a finished one too, from `readRuns`), or throws. Its conversation so far, then live, arrives as `WindowEvent`s; a `status` event carries `LiveState` (state, model, the streaming reply, running tools, queued messages). The handle has `say(text)` (a message from the user to a live agent), `resume(text)` (the same to a finished one, which goes on in its earlier conversation as the main agent's `tell` would resume it; only the main agent's own subagents resume, and a nested one throws "Only <parent> can resume it"), `interrupt()`, `stop()` (it ends and its parent gets the usual "Stopped by the user" report) and `close()`, which detaches only. A finished agent sends a `finished` event, and another one after a resume.
- `resumeCutOff(profileDir)`: resumes the subagents the last close or crash cut off (records with `cutOff`), and tells the main agent once, as interactive Pi does when it opens the profile. An RPC host resumes none by itself, so this is its way to, once its user says so.

It can import history into a profile the way `/optchat import` does, with the app choosing instead of the terminal pickers ([import.md](import.md#from-another-app)):

- `historyRoots(source, home?)`, `scanLocal(source, roots?)`, `scanClaudeMemories(root?)`, `scanChatGPT(path)`: the conversations each source has, `Scan` (`Conversation[]`, newest first, and warnings). They read no profile and call no model. `historyRoots` gives the folders a source keeps under `home` (the user's by default), so an app's tests can scan a folder of their own.
- `readConversation(conversation, signal?)`: parse on the machine with the source file. Combine the results into a `ParsedImport` for preview: `entries` (the `ImportedEntry` records), `warnings`, and `conversations` (the number of picks). Set `conversation.project` before parsing to label the machine in memory without changing receipts. Local conversations take precedence on duplicates, then parsed picks in the order supplied.
- `parseImportedEntry(value)`: validate an entry received from another machine before preview. Returns an `ImportedEntry` with extra fields removed, or `undefined` for an invalid entry. Staging applies the same check to every JSONL record.
- `previewImport(profileDir, conversations, signal?, parsed?)`: what importing those conversations, from any mix of sources, would add (`added`, `skipped` as already in memory, `warnings`) and build (`append` and `rebuild`, each with rough source `tokens`, new `summaries`, unbuilt `longLeaves` over 512 bytes, and `merges`, the internal merges that call the compactor, since a pair whose lines joined stay within 512 bytes is kept for free; `tokens` counts each message up to the 100,000 characters a summarizer is sent). It writes nothing.
- `startImport(profileDir, { conversations, mode, chatgpt?, entries?, model? })`: the Pi that owns the profile stages the import and runs it; this returns once it runs. `chatgpt` is the path the ChatGPT conversations were scanned from: their contents stay out of the request, and the owner reads them there again. Optional `model` (`{ provider, model, thinking }`) overrides the profile's compactor just for this import, saved in `imports/pending.json` so Pause → Resume keeps it without changing `config.json`. An owner too old to keep it fails with an update message instead of running on the profile's compactor: starting one needs pi-optchat 0.12.10 or newer, resuming one 0.12.11 or newer.
  - For parsed picks, write the same `entries` in order to a local JSONL file (one per line, no extra conversation notes) and pass its path as `entries`. The file can be removed when `startImport` returns; pause and resume need only the staged import. Older owners refuse the request rather than omitting these picks.
- `controlImport(profileDir, 'pause' | 'resume' | 'discard')`: pauses the running import, resumes a paused or failed one, or drops a pending one (with no Pi on the profile, a discard happens under its lock).
- `readImport(profileDir)`: `ImportStatus`, at any time and without Pi: `idle` (with `last`, the latest finished import), or `running`, `paused` or `failed` with the import's mode, numbers, optional `model` override and `error`. An import whose Pi quit reads `paused`.

## Making a read-only memory replica

Use a dedicated replica directory, **never a live profile**. The app transports `memoryManifest(replicaDir)` to the owner, calls `memoryDelta(profileDir, manifest)` there, then `applyMemoryDelta(replicaDir, delta)` on the replica. Keep `delta.files` in order and its `data` as bytes. Use one writer and get a new manifest after an interrupted copy.

The first copy includes the active generation, images, `config.json` and `AGENTS.md`, not runs, journals or usage. Later copies send only missing log bytes and changed files. Import generations switch after all their files land. Applying a copy publishes its completed generation in `sync.json` last. Use `markMemorySync` to signal `syncing`, `offline` or `failed` without losing the last committed generation. For resumable transfers, see [Memory sync](remote-agents.md#memory-sync).

## Windows differences

- **Named pipes, not socket files.** The profile lock and the connected-window bridge listen on `\\.\pipe\optchat-<hash>-lock` and `optchat-<hash>-windows`, where the hash comes from the profile path: a Windows pipe has no filesystem entry inside the profile, so the hash is the only thing separating profiles. Pipes are machine-wide and carry no file permissions, so a Windows profile is not permission-protected the way a POSIX socket file (mode 0600) is.
- **File modes and fsync** (profile folder 0700, socket 0600, directory fsync after a rename) are POSIX-only and are skipped on Windows.
