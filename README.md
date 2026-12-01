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
- VS Code theme and narrow-sidebar styling

## Requirements

- Bun
- Ollama running locally on port `11434`

The extension communicates only with `127.0.0.1:11434` and rejects HTTP redirects.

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

## Session storage

By default, sessions are stored under VS Code's global storage directory. The
application-scoped `localAI.sessions.storagePath` setting accepts an absolute
local directory; it cannot be overridden by workspace settings. In Settings →
Storage, Browse only updates the pending directory selection. **Apply Storage
Changes** validates the directory and asks how to handle existing sessions
before updating the global setting. The panel distinguishes the pending
selection from the active location and reports unavailable storage without
falling back to another directory.

To use `/media/abdulrahman/Partition-D/local-ai-chat`, select **Custom directory**
in **Settings → Storage**, enter or browse to that path, then apply and choose
whether to move, copy, or leave existing sessions behind. Migration verifies
copied session data before committing the setting, never overwrites matching
sessions, and blocks writes while cross-window session locks are checked.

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
