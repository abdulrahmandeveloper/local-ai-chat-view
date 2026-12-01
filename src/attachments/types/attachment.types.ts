export type AttachmentKind =
  | "file"
  | "folder"
  | "editor"
  | "selection"
  | "image"
  | "text";

export interface AttachmentReference {
  id: string;
  kind: AttachmentKind;
  name: string;
  mediaType: string;
  sizeBytes: number;
  contentHash: string;
  storageRef: string;
  createdAt: number;
  estimatedContextCostTokens: number;
  workspaceRelativePath?: string;
  startLine?: number;
  endLine?: number;
  wasDirty?: boolean;
}

export interface WorkspaceAttachmentCandidate {
  path: string;
  kind: "file" | "folder";
}

export interface ModelCapabilities {
  status: "known" | "unknown";
  completion?: boolean;
  vision?: boolean;
  toolCalling?: boolean;
  thinking?: boolean;
  embeddings?: boolean;
}
