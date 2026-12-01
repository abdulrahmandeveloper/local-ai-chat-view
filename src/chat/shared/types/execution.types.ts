export type ExecutionPhase =
  | "idle"
  | "loading-model"
  | "processing-request"
  | "receiving-reasoning"
  | "generating-response"
  | "requesting-tool"
  | "executing-tool"
  | "awaiting-approval"
  | "completed"
  | "cancelled"
  | "failed"
  | "interrupted";
