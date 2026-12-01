import { DEFAULT_CHAT_PREFERENCES } from "../../shared/constants/preferences.constants";
import type { ExtensionResponse } from "../../shared/protocol/types/response.types";
import type { WebviewStateSnapshot } from "../../shared/protocol/types/snapshot.types";
import type { ChatMode, ChatViewState } from "../types/webviewState.types";

export function createWebviewState(): ChatViewState {
  const { mode, systemPrompt, numCtx, historyEnabled, maxIterations } =
    DEFAULT_CHAT_PREFERENCES;
  return {
    mode,
    systemPrompt,
    numCtx,
    historyEnabled,
    maxIterations,
    chatConversation: [],
    agentConversation: [],
    status: "connecting",
    models: [],
    pendingAttachments: [],
    modelCapabilities: { status: "unknown" },
    sessions: [],
    currentSessionId: "",
    sessionReadOnly: false,
    sessionStorage: { path: "", isDefault: true, available: false },
    activeRequestId: null,
    activeMode: mode,
    activeApproval: null,
    streamedContent: "",
    streamedThinking: "",
    activeInspectorRequestId: null,
  };
}

export function restoreWebviewState(snapshot: WebviewStateSnapshot): ChatViewState {
  const execution = snapshot.activeExecution;
  return {
    ...snapshot.preferences,
    chatConversation: snapshot.chatConversation,
    agentConversation: snapshot.agentConversation,
    status: snapshot.sessionStorage.available ? snapshot.status : "error",
    models: snapshot.models,
    pendingAttachments: snapshot.pendingAttachments,
    modelCapabilities: snapshot.modelCapabilities ?? { status: "unknown" },
    sessions: snapshot.sessions,
    currentSessionId: snapshot.currentSessionId,
    sessionReadOnly: snapshot.sessionReadOnly,
    sessionStorage: snapshot.sessionStorage,
    contextMemory: snapshot.contextMemory,
    workspaceUri: snapshot.workspaceUri,
    activeRequestId: execution?.active ? execution.requestId : null,
    activeMode: execution?.mode ?? snapshot.preferences.mode,
    activeApproval: snapshot.pendingApproval ?? null,
    streamedContent: execution?.streamedContent ?? "",
    streamedThinking: execution?.streamedThinking ?? "",
    activeInspector: execution?.inspector ?? snapshot.lastInspector,
    activeInspectorRequestId: execution?.requestId ?? null,
  };
}

export function beginWebviewRequest(
  state: ChatViewState,
  requestId: string,
  mode: ChatMode,
): ChatViewState {
  return {
    ...state,
    activeMode: mode,
    activeRequestId: requestId,
    activeInspectorRequestId: requestId,
    activeInspector: undefined,
    streamedContent: "",
    streamedThinking: "",
  };
}

export function finishWebviewRequest(state: ChatViewState): ChatViewState {
  return {
    ...state,
    activeRequestId: null,
    activeApproval: null,
    streamedContent: "",
    streamedThinking: "",
  };
}

type ExecutionUpdate = Extract<
  ExtensionResponse,
  { type: "chatChunk" | "chatDone" | "agentDone" | "agentHistory" | "inspectorUpdate" }
>;

export function applyExecutionUpdate(
  state: ChatViewState,
  update: ExecutionUpdate,
): ChatViewState {
  if (update.type === "inspectorUpdate") {
    if (update.requestId !== state.activeInspectorRequestId) {
      return state;
    }
    const events = state.activeInspector
      ? [...state.activeInspector.events, ...update.inspector.events].slice(-300)
      : update.inspector.events;
    return { ...state, activeInspector: { ...update.inspector, events } };
  }

  if (update.requestId !== state.activeRequestId) {
    return state;
  }

  switch (update.type) {
    case "chatChunk":
      return {
        ...state,
        streamedContent: state.streamedContent + update.content,
        streamedThinking: state.streamedThinking + update.thinking,
      };
    case "chatDone":
      return {
        ...state,
        chatConversation: [
          ...state.chatConversation,
          {
            role: "assistant",
            content: state.streamedContent,
            thinking: state.streamedThinking || undefined,
          },
        ],
      };
    case "agentDone":
    case "agentHistory":
      return {
        ...state,
        agentConversation: update.messages.filter((message) => message.role !== "system"),
      };
  }
}
