export interface MemoryFileStatus {
  path: string;
  exists: boolean;
  bytes: number;
}

export interface MemoryStatus {
  home: string;
  profileFiles: MemoryFileStatus[];
  wikiFiles: string[];
  historyLines: number;
  stagingFiles: string[];
  dreamCursor: number;
}

export interface MemoryHistoryRecord {
  timestamp: string;
  chat_id: string;
  role: "user" | "assistant";
  text: string;
}

export interface MemorySearchMatch {
  path: string;
  line: number;
  snippet: string;
}

export interface MemoryProposalResult {
  path: string;
  bytes: number;
}
