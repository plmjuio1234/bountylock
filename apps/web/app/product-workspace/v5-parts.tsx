import type { EscrowTotals, StatusTone } from "./v5-format";
import { barWeight, groupedAmount } from "./v5-format";

export function LockGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 24 24" width="16">
      <rect height="9" rx="2" width="14" x="5" y="11" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

export function StatusText({ status }: { status: StatusTone | null }) {
  return status ? <span className={`st ${status.tone}`}>{status.label}</span> : <span className="st">상태 확인 필요</span>;
}

export function EscrowBar({ totals, decimals }: { totals: EscrowTotals; decimals: number }) {
  return (
    <div aria-hidden="true" className="bar">
      <span className="k-av" style={{ flex: barWeight(totals.available, decimals) }} />
      <span className="k-re" style={{ flex: barWeight(totals.reserved, decimals) }} />
      <span className="k-pa" style={{ flex: barWeight(totals.paid, decimals) }} />
    </div>
  );
}

export function BeforeAfter({ totals, amount, decimals, className = "" }: { totals: EscrowTotals; amount: bigint; decimals: number; className?: string }) {
  const after = totals.available - amount;
  return (
    <div className={`cmp${className ? ` ${className}` : ""}`}>
      <div className="cr">
        <span>지금</span>
        <EscrowBar decimals={decimals} totals={totals} />
        <b className="num">예약 가능 {groupedAmount(totals.available, decimals)}</b>
      </div>
      <div className="cr">
        <span>수락 후</span>
        <div aria-hidden="true" className="bar">
          <span className="k-av" style={{ flex: barWeight(after > BigInt(0) ? after : BigInt(0), decimals) }} />
          <span className="k-re" style={{ flex: barWeight(totals.reserved, decimals) }} />
          <span className="k-re new" style={{ flex: barWeight(amount, decimals) }} />
          <span className="k-pa" style={{ flex: barWeight(totals.paid, decimals) }} />
        </div>
        <b className="num">예약 가능 {after >= BigInt(0) ? groupedAmount(after, decimals) : "부족"}</b>
      </div>
    </div>
  );
}
