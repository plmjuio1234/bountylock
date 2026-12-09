import { formatUnits, parseUnits } from "viem";
import { type Project, type Report, formatTokenAmount, reportDateFormatter } from "./shared";

export type EscrowTotals = { available: bigint; reserved: bigint; paid: bigint; total: bigint };

export function escrowTotals(project: Project | null, reports: Report[]): EscrowTotals | null {
  if (!project || project.availableBalance === null || project.reservedBalance === null) return null;
  const available = BigInt(project.availableBalance);
  const reserved = BigInt(project.reservedBalance);
  const paid = reports.reduce(
    (sum, report) => (report.status.toLowerCase() === "paid" && report.agreedAmount ? sum + BigInt(report.agreedAmount) : sum),
    BigInt(0),
  );
  return { available, reserved, paid, total: available + reserved + paid };
}

export function groupedAmount(value: string | bigint, decimals: number) {
  const plain = formatTokenAmount(String(value), decimals);
  const [whole, fraction] = plain.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fraction ? `${grouped}.${fraction}` : grouped;
}

export function barWeight(value: bigint, decimals: number) {
  return Number(formatUnits(value, decimals));
}

export function parsedAmount(value: string, decimals: number): bigint | null {
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  try {
    const amount = parseUnits(trimmed, decimals);
    return amount > BigInt(0) ? amount : null;
  } catch {
    return null;
  }
}

export function reportNumber(id: string) {
  return `#${id.slice(2, 6).toUpperCase()}`;
}

export function projectLabel(id: string) {
  return `프로젝트 #${id.slice(2, 6).toUpperCase()}`;
}

const shortDateFormatter = new Intl.DateTimeFormat("ko-KR", {
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "Asia/Seoul",
});

export function shortDate(value: string) {
  return shortDateFormatter.format(new Date(value));
}

export function fullDate(value: string) {
  return reportDateFormatter.format(new Date(value));
}

export type StatusTone = { label: string; tone: "nw" | "re" | "pa" | "rj" };

export function statusTone(status: string): StatusTone | null {
  switch (status.toLowerCase()) {
    case "submitted":
    case "received":
      return { label: "새 제보", tone: "nw" };
    case "accepted":
    case "pending":
      return { label: "투표 중", tone: "re" };
    case "paid":
      return { label: "지급 완료", tone: "pa" };
    case "approved":
      return { label: "승인", tone: "pa" };
    case "rejected":
      return { label: "반려", tone: "rj" };
    case "expired":
      return { label: "기한 만료", tone: "rj" };
    default:
      return null;
  }
}

export function splitReportText(text: string) {
  const fence = /```[^\n]*\n([\s\S]*?)```/.exec(text);
  if (!fence) return { code: null, prose: text.trim() };
  return { code: fence[1].replace(/\n$/, ""), prose: (text.slice(0, fence.index) + text.slice(fence.index + fence[0].length)).trim() };
}
