import { formatUnits } from "viem";
import { type StatusKind } from "../../components/ui";
import { ApiRequestError } from "../../lib/api";

export type ProjectCategory = "bug_bounty" | "contest" | "delivery" | "bounty_request";

export const MAX_REVIEWERS = 7;

export const projectCategories: Record<ProjectCategory, { label: string; item: string; template: Record<string, unknown> }> = {
  bug_bounty: {
    label: "버그 바운티",
    item: "제보",
    template: { scope: "스마트 컨트랙트와 웹 서비스", severity: ["critical", "high", "medium"], disclosure: "수락 전 공개 금지" },
  },
  contest: {
    label: "공모전 심사",
    item: "응모작",
    template: { criteria: ["완성도", "창의성", "실현 가능성"], submission: "PDF 또는 링크", prize: "심사 통과작 지급" },
  },
  delivery: {
    label: "외주 납품 검수",
    item: "납품물",
    template: { deliverables: ["최종 결과물", "소스 코드"], acceptance: "요구사항 명세 충족", revisions: 2 },
  },
  bounty_request: {
    label: "현상 의뢰",
    item: "결과물",
    template: { goal: "해결할 문제", proof: "결과 증빙 자료", reward: "첫 승인 결과물에 지급" },
  },
};

export function majorityThreshold(reviewerCount: number) {
  return Math.floor(reviewerCount / 2) + 1;
}

export type ProjectFields = {
  title: string;
  description: string;
  conditions: string;
  reviewers: { key: string; address: string }[];
  threshold: number;
  category: ProjectCategory;
  isPublic: boolean;
};

export const emptyProjectFields: ProjectFields = {
  title: "",
  description: "",
  conditions: JSON.stringify(projectCategories.bug_bounty.template, null, 2),
  reviewers: [{ key: "reviewer-1", address: "" }, { key: "reviewer-2", address: "" }, { key: "reviewer-3", address: "" }],
  threshold: 2,
  category: "bug_bounty",
  isPublic: true,
};

export type Project = {
  id: string;
  owner: string;
  reviewers: string[];
  threshold: number;
  category: ProjectCategory;
  isPublic: boolean;
  title: string;
  description: string;
  conditions: Record<string, unknown>;
  availableBalance: string | null;
  reservedBalance: string | null;
  createdAt: string;
};

export type Report = {
  id: string;
  projectId: string;
  title: string;
  author: string;
  reportHash: string;
  submittedAt: string;
  agreedAmount: string | null;
  onChainAmount: string | null;
  deadline: string | null;
  approvals: number;
  rejections: number;
  status: string;
};

export type ReportDetail = Report & { text: string };

export type Attachment = { id: string; filename: string; contentType: string; size: number; createdAt: string };

export type ChainHistory = {
  event: string;
  txHash: string;
  blockNumber: string;
  logIndex: number;
  reviewer?: string;
  approved?: boolean;
  projectionStatus: "pending" | "applied" | "unassociated" | "quarantined";
};

export type ReportSort = "newest" | "oldest";

export type AuthState = {
  identity: string;
  status: "restoring" | "needs-auth" | "failed" | "ready";
  csrfToken?: string;
  error?: string;
};

export type RemoteState<T> =
  | { key: string; status: "loading" }
  | { key: string; status: "ready"; data: T }
  | { key: string; status: "error"; error: string };

export type WorkspaceSection = "inbox" | "settings" | "funds" | "board";

export type BoardProject = Omit<Project, "reviewers"> & { reviewerCount: number; submissionCount: number };

export type ProjectDraft = {
  projectId: `0x${string}`;
  txHash: `0x${string}`;
  reviewers: `0x${string}`[];
  threshold: number;
  category: ProjectCategory;
  isPublic: boolean;
  title: string;
  description: string;
  conditions: Record<string, unknown>;
};

export type TransactionRecovery = {
  hash: `0x${string}`;
  kind: "transaction" | "deposit-approval";
  projectId: string;
  amount?: string;
};

export const EMPTY_PROJECTS: Project[] = [];

export const EMPTY_REPORTS: Report[] = [];

export const erc20BalanceAbi = [{
  type: "function",
  name: "balanceOf",
  stateMutability: "view",
  inputs: [{ name: "account", type: "address" }],
  outputs: [{ name: "balance", type: "uint256" }],
}] as const;

export const reportSortOptions = [
  { label: "최신순", value: "newest" },
  { label: "오래된 순", value: "oldest" },
];

export const productTimeZone = "Asia/Seoul";

export const reportDateFormatter = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: productTimeZone,
});

export const deadlineFormatter = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: productTimeZone,
});

export function shortAddress(address: string) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function formatTokenAmount(value: string, decimals: number) {
  const formatted = formatUnits(BigInt(value), decimals);
  return formatted.includes(".") ? formatted.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1") : formatted;
}

export function formatDate(value: string) {
  return `${reportDateFormatter.format(new Date(value))} KST`;
}

export function reportState(value: string): { label: string; kind: StatusKind } | null {
  switch (value.toLowerCase()) {
    case "submitted":
    case "received":
      return { label: "접수", kind: "received" };
    case "accepted":
    case "pending":
      return { label: "검토 중", kind: "pending" };
    case "approved":
    case "paid":
      return { label: value.toLowerCase() === "paid" ? "지급 완료" : "승인", kind: "approved" };
    case "rejected":
      return { label: "반려", kind: "rejected" };
    case "expired":
      return { label: "기한 만료", kind: "rejected" };
    default:
      return null;
  }
}

export function isWalletRejection(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: number | string; name?: string; message?: string };
  return (
    candidate.code === 4001 ||
    candidate.code === "4001" ||
    candidate.name?.includes("UserRejected") === true ||
    /user rejected|request rejected|rejected the request/i.test(candidate.message ?? "")
  );
}

export function errorMessage(error: unknown) {
  if (process.env.NODE_ENV === "development" && error instanceof Error) {
    console.error("[BountyLock product diagnostics]", error);
  }
  if (isWalletRejection(error)) return "지갑에서 요청을 취소했습니다.";
  const message = error instanceof Error ? error.message.trim() : "";
  if (/\bProvider not found\b|\bProviderNotFoundError\b/i.test(message)) {
    return "브라우저 지갑을 찾지 못했습니다. 지갑을 설치하거나 연결 상태를 확인해 주세요.";
  }
  if (/failed to fetch|fetch failed|networkerror|load failed/i.test(message)) {
    return "서버에 연결하지 못했습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.";
  }
  if (/unsupported chain|chain not configured|chain mismatch/i.test(message)) {
    return "지원하지 않는 네트워크입니다. 안내된 네트워크로 전환한 뒤 다시 시도해 주세요.";
  }
  if (error instanceof SyntaxError) return "입력한 JSON 형식을 확인해 주세요.";
  if (error instanceof ApiRequestError) {
    if (
      /[가-힣]/.test(message) &&
      !/Version:\s*@|@(?:wagmi|viem)|\b(?:TypeError|RangeError|ReferenceError|SyntaxError|Error):|\n\s*at\s/i.test(message)
    ) return message;
    if (error.status === 401) return "인증 세션이 만료되었습니다. 지갑을 다시 인증해 주세요.";
    if (error.status === 403) return "이 작업을 수행할 권한이 없습니다.";
    if (error.status === 404) return "요청한 정보를 찾을 수 없습니다.";
    if (error.status === 409) return "현재 상태가 변경되었습니다. 새로고침한 뒤 다시 시도해 주세요.";
    if (error.status === 429) return "요청이 많습니다. 잠시 후 다시 시도해 주세요.";
    if (error.status >= 500) return "서버가 요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.";
  }
  if (
    message &&
    /[가-힣]/.test(message) &&
    !/Version:\s*@|@(?:wagmi|viem)|\b(?:TypeError|RangeError|ReferenceError|SyntaxError|Error):|\n\s*at\s/i.test(message)
  ) return message;
  return "요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.";
}

export function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}
