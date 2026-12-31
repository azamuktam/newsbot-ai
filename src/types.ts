export type ArticleStatus =
  | "draft"
  | "scored"
  | "scoring"
  | "posting"
  | "confirmed"
  | "rejected"
  | "sent_for_confirmation"
  | "sent_confirm_failed";

export type PostingStatus = "draft" | "posting" | "posted" | "failed" | "uncertain";

export type ApprovalStatus = "none" | "pending" | "approved" | "rejected";

export interface Article {
  slug: string;
  title: string;
  description: string;
  link: string;
  posted: PostingStatus;
  status: ArticleStatus;
  publishedAt: string;
  createdAt: string;
  updatedAt: string;
  thumbnail: string;
  source: string;
  category: string;
  headline?: string;
  summary?: string;
  headlineRu?: string;
  summaryRu?: string;
  score?: number;
  embedding?: string;
  expirationTime?: number;
  messageId?: number;
  messageIdRu?: number;
  lastError?: string;
  lastErrorAt?: string;
  scoreAttempts?: number;
  enriched?: boolean;
  approval?: ApprovalStatus;
  scoreModel?: string;
  scorePromptHash?: string;
  scoredAt?: string;
  postedAt?: string;
  publishQueuedAt?: string;
  searchIndexedAt?: string;
  searchIndexError?: string;
}

export interface ChannelState {
  id: string;
  lastPostedAt?: string;
  lastCooldownBypassAt?: string;
  slotOwner?: string;
  slotUntil?: string;
  slotBypassed?: boolean;
  prompt?: string;
  score_prompt?: string;
  name?: string;
}
