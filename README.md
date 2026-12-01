# Local AI Chat View

Local AI Chat View is a VS Code sidebar chat client for an Ollama server at
`http://127.0.0.1:11434`. It does not start Ollama, use a cloud provider, index the
workspace, or add hidden prompt context.

## Features

- Dynamic Ollama model discovery and manual refresh
- Streaming `/api/chat` responses
- Conversation history kept in webview state
- Stop/cancel and 120-second generation timeout
- GPT-OSS reasoning sections for `message.thinking`
- Optional context length, temperature, output limit, reasoning effort, and system prompt
- Request inspector showing the payload and conversation message count
- VS Code theme and narrow-sidebar styling

## Requirements

- Bun
- Ollama running locally on port `11434`

The extension communicates only with `127.0.0.1:11434` and rejects HTTP redirects.

## Manual testing

1. Start Ollama outside VS Code.
2. Open this repository in VS Code.
3. Press `F5` to launch the Extension Development Host.
4. Open **Local AI Chat** from the Activity Bar.
5. Confirm that installed models appear and the status becomes **Connected**.
6. Send a prompt. Open **Settings** to configure inference parameters.
7. Use **Stop** during generation and **New conversation** to clear history.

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
