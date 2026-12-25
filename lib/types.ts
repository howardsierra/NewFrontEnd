import type { RequestErrorCode } from "./request-errors";

// Shared types used across the app.

export type ProviderKind = "openrouter" | "anthropic" | "openai" | "gemini" | "custom";

/** A configured provider connection (stored in the browser). */
export interface ProviderConfig {
  id: string;
  /** Which protocol/transport to use. "custom" means an OpenAI-compatible endpoint. */
  kind: ProviderKind;
  /** Human label shown in the UI, e.g. "OpenAI", "My LM Studio". */
  label: string;
  apiKey: string;
  /** Base URL. Only required/editable for custom providers. */
  baseUrl?: string;
  /** Optional extra request headers (e.g. for Azure-style `api-key` auth). */
  headers?: Record<string, string>;
  /** Optional default model id for this provider. */
  defaultModel?: string;
  /** Use the OpenAI Responses API (/responses) instead of chat completions. */
  useResponsesApi?: boolean;
  /** Optional UI hint and "get key" link (carried from a custom preset). */
  hint?: string;
  keysUrl?: string;
  enabled: boolean;
}

export interface ModelInfo {
  id: string;
  label?: string;
  /** Context window in tokens, when known. */
  contextLength?: number;
  /** Price in USD per 1M tokens, when known (e.g. from OpenRouter). */
  pricing?: { input: number; output: number };
  /** Whether the model accepts image input, when the provider reports it. */
  vision?: boolean;
  /** Whether the model accepts audio input, when the provider reports it. */
  audio?: boolean;
}

/** A piece of content attached to a user message. */
export interface Attachment {
  id: string;
  name: string;
  /** MIME type as reported by the browser. */
  mime: string;
  size: number;
  /** "text" => inlined into the prompt. "image" => vision input. "audio" => MP3 for models that can listen. */
  kind: "text" | "image" | "audio";
  /** Extracted text (for text/pdf/code/json). */
  text?: string;
  /** data: URL (for images and audio). */
  dataUrl?: string;
  /** Length in seconds (for audio). */
  duration?: number;
}

export interface ChatMessage {
  id: string;
  role: "system" | "user" | "assistant";
  content: string;
  attachments?: Attachment[];
  /** Wall-clock timestamp (ms). */
  createdAt: number;
  /** Bookkeeping shown in the UI. */
  model?: string;
  providerLabel?: string;
  /** True while the assistant message is still streaming. */
  streaming?: boolean;
  revisionOf?: string;
  fileRevision?: { fileId: string; partIndex: number };
  fileNotice?: string;
  error?: string;
  errorCode?: RequestErrorCode;
  retryAt?: number;
  /** Retained only to retry image generation using the same mode and size. */
  imageRequest?: { prompt: string; size: string };
  /** Real token usage reported by the provider, when available. */
  usage?: TokenUsage;
  /** Streamed reasoning ("thinking") from models that expose it. */
  reasoning?: string;
  /** Estimated cost in USD for this message, when pricing is known. */
  cost?: number;
  /** When Undo brought this message back (a deletion before this no longer applies). */
  restoredAt?: number;
}

export interface TokenUsage {
  input: number;
  output: number;
}

/** Events streamed from /api/chat to the client (NDJSON, one per line). */
export type StreamEvent =
  | { t: "d"; v: string } // text delta
  | { t: "r"; v: string } // reasoning / "thinking" delta
  | { t: "u"; in: number; out: number } // usage
  | { t: "e"; v: string } // error
  | { t: "p" }; // keep-alive while the model is working silently

export interface GenerationParams {
  temperature: number;
  maxTokens: number;
  topP: number;
  systemPrompt: string;
}

export interface Conversation {
  id: string;
  title: string;
  messages: ChatMessage[];
  providerId: string | null;
  model: string | null;
  /** Optional active persona (advanced system prompt) for this conversation. */
  personaId?: string | null;
  params: GenerationParams;
  createdAt: number;
  updatedAt: number;
  /**
   * Other versions of the chat from a point onward (edits and regenerations),
   * keyed by the id of the message just before the fork ("^" for the start).
   * The active version lives in `messages`; its slot in `tails` is empty.
   */
  alternates?: Record<string, MessageVersions>;
  /** Messages deleted from this chat (id → time), so sync doesn't bring them back. */
  deletedMessages?: Record<string, number>;
}

export interface MessageVersions {
  tails: ChatMessage[][];
  active: number;
}

/** Request body sent from the client to /api/chat. */
export interface ChatRequest {
  kind: ProviderKind;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  useResponsesApi?: boolean;
  model: string;
  params: GenerationParams;
  messages: Array<{
    role: "system" | "user" | "assistant";
    content: string;
    images?: string[]; // data URLs
    audio?: string[]; // data URLs (MP3)
  }>;
}

export const DEFAULT_PARAMS: GenerationParams = {
  temperature: 0.8,
  maxTokens: 4096,
  topP: 1,
  systemPrompt: "",
};
