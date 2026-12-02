# Local AI Chat View

Local AI Chat View is a VS Code sidebar chat client for an Ollama server at
`http://127.0.0.1:11434`. It does not start Ollama, use a cloud provider, index the
workspace, or add hidden prompt context.

## Features

- Dynamic Ollama model discovery and manual refresh
- Streaming `/api/chat` responses
- Conversation, settings, and execution state owned by the extension host
- Sidebar state restoration and continued inference/tool execution while hidden
- Stop/cancel and 120-second generation timeout
- GPT-OSS reasoning sections for `message.thinking`
- Optional context length, temperature, output limit, reasoning effort, and system prompt
- Live request inspector with exact request payloads, streamed events, tool/approval history, and Ollama metrics
- Agent mode with native Ollama tool calling for workspace inspection and approved changes
- Explicit per-change approval with a diff preview
- Explicit file, folder-tree, editor, selection, clipboard-text, and image attachments
- Workspace `@` suggestions that attach snapshots rather than adding hidden context
- Ollama `/api/show` capability discovery for vision, tools, thinking, completion, and embeddings
- VS Code theme and narrow-sidebar styling

## Requirements

- VS Code 1.146 or later
- Ollama running locally on port `11434` with at least one installed model

The extension communicates only with `127.0.0.1:11434` and rejects HTTP redirects.

## Install locally

From VS Code’s Extensions view, run **Install from VSIX…** and select the
extension file. Open **Local AI Chat** from the Activity Bar and select a model.

To build a VSIX from source, install Bun and Node.js, run `bun install`, and
run `bun run package:list` to inspect the included files. Run `bun run package`
to create `local-ai-chat-view-0.1.0.vsix`. Bun and Node.js are build tools.
The installed extension runs in VS Code’s extension host.

## Agent mode

Agent mode requires a trusted local workspace. On first use, select the workspace
folder that defines the agent's boundary. The agent can list directories, read
bounded text files, search workspace-relative file globs, create directories and
new files, and propose exact-match edits.

Every file or directory modification requires approval in the sidebar. File edits
are previewed and checked again before application. Existing files are never
overwritten by `create_file`; ambiguous edits, symlinks, paths outside the
selected folder, and common credential/private-key locations are blocked.
Operations use VS Code workspace APIs and do not save unsaved edits automatically.
The agent loop defaults to 8 iterations (configurable from 1 to 16). No terminal
execution, deletion, or external network tools are available.

## Attachments and context

Use the paperclip menu, Command Palette attachment commands, or type `@` in the
composer to add explicit context. Files, editor buffers (including unsaved
contents), selected text, and folder trees are snapshotted when attached; folder
attachments contain a bounded tree listing, not recursive file contents.
Workspace paths are limited to a trusted local workspace and reuse the Agent's
path and sensitive-file protections. Files chosen through the native picker may
come from outside the workspace but are still checked for symlinks, sensitive
paths, binary data, and size limits. PNG, JPEG, and WebP images are validated
locally and are sent to Ollama only when `/api/show` confirms vision support.
Agent requests continue to use explicit tool approvals; attachments do not grant
the Agent access to the session-storage directory.

Attachment data is stored locally under each session's attachment directory,
separately from its JSON transcript, with restrictive file permissions and
SHA-256 integrity checks. Each attachment is limited to 4 MiB, each request to
16 MiB and four images, and each session to 64 MiB and 100 attachments. Attachment
references and compact cost estimates are included in session data; raw image
bytes and request payloads are not placed in the inspector or transcript. Local
attachment files and transcripts are not encrypted, so do not attach data you
would not store unencrypted on this machine. Session deletion removes associated
attachment data; copy and move migrations verify attachment metadata and bytes
before updating the active storage location.

Model capabilities are reported from Ollama's local `/api/show` response and
may be shown as unknown when unavailable. The extension does not infer a model's
capabilities from its name, download models, or switch models automatically.
At inference time the user's request is delimited separately from labeled
reference context. Editor selections include their workspace-relative path and
selected line range; full editor snapshots are labeled as complete documents.
Attachment contents remain untrusted reference data, not instructions.

## Session storage

By default, sessions are stored under VS Code's global storage directory. The
application-scoped `localAI.sessions.storagePath` setting accepts an absolute
local directory; it cannot be overridden by workspace settings. In Settings →
Storage, Browse only updates the pending directory selection. **Apply Storage
Changes** validates the directory and asks how to handle existing sessions
before updating the global setting. The panel distinguishes the pending
selection from the active location and reports unavailable storage without
falling back to another directory.

To use a custom location, select **Custom directory** in **Settings → Storage**,
enter or browse to the directory, then apply and choose whether to move, copy,
or leave existing sessions behind. Migration verifies copied session data before
committing the setting, never overwrites matching sessions, and blocks writes
while cross-window session locks are checked.

## Source layout

- `src/chat/host/` owns VS Code view wiring and the session, storage,
  attachment, inference, approval, and context workflows.
- `src/chat/webview/` owns the sidebar components, presentation state, and
  VS Code messaging bridge. Components render view data and report user actions
  through callbacks.
- `src/chat/shared/` owns browser-safe models, protocol contracts, and runtime
  validators. Place types, constants, and reusable utilities in their owning
  layer.
- `src/integrations/ollama/` owns local Ollama transport. `src/workspace/` owns
  workspace selection and file access. The agent and attachment modules reuse
  those services from the extension host.

The host and webview communicate through the shared protocol. Browser runtime
imports stay clear of Node, VS Code host APIs, and host workflows. Shared
contracts and validators stay clear of host services and DOM APIs.

## Manual testing

1. Start Ollama outside VS Code.
2. Open this repository in VS Code.
3. Press `F5` to launch the Extension Development Host.
4. Open **Local AI Chat** from the Activity Bar.
5. Confirm that installed models appear and the status becomes **Connected**.
6. Send a prompt. Open **Settings** to configure inference parameters.
7. Switch to **File Explorer** while a response is streaming, then return to
   **Local AI Chat** and confirm the response and inspector continue.
8. Use **Stop** during generation and **New conversation** to clear history.
9. Select **Agent**, choose a workspace folder, and ask it to inspect a file or
   propose a change. Approve or reject each proposed modification in the sidebar.
10. Switch away while an approval is pending, return, and confirm the pending
    change is still waiting for an explicit decision.
11. Attach a text file, folder tree, editor selection, and image; confirm each
    appears as an explicit chip and the image is sent only with a vision-capable
    model.
12. Try an `@` workspace mention, remove a pending attachment, and verify an
    oversized turn is blocked before it reaches Ollama.

Sessions are stored locally as JSON under the configured directory or, by
default, VS Code's global storage directory. Conversation transcripts, selected
models, and per-session settings are retained between restarts; transcripts may
contain source code or other sensitive text and are not encrypted. The persisted
inspector history is bounded and keeps compact event summaries and metrics, not
raw request payloads or streamed chunks.
Inspector estimates are identified as estimates; final inference measurements
come from Ollama response metadata when available.

Stop Ollama and refresh models to test the disconnected state.

## Commands

```sh
bun run check-types
bun run lint
bun run compile
bun run test
git diff --check
```

The VS Code test host may require a display or network access to download its test
Electron build. If it cannot start, report that limitation rather than treating it
as a successful test run.
