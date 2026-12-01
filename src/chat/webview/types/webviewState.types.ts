import type { AgentMessage } from "../../../agent/types/agent.types";
import type { ConversationMessage } from "../../shared/types/message.types";
import type { ChatPreferences } from "../../shared/types/preferences.types";

export type ChatMode = "chat" | "agent";

export interface ModelInfo {
  name: string;
  size: number;
  modifiedAt: string;
}

export interface ChatViewState extends ChatPreferences {
  chatConversation: ConversationMessage[];
  agentConversation: AgentMessage[];
}

export interface MentionOption {
  label: string;
  description: string;
  action:
    | {
        type: "workspace";
        candidate: { path: string; kind: "file" | "folder" };
      }
    | { type: "editor" }
    | { type: "selection" };
}
