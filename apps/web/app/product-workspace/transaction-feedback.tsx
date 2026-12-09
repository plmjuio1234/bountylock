import { Button } from "../../components/ui";

import type { WorkspaceModel } from "./use-workspace-model";
export function TransactionFeedback({ model }: { model: WorkspaceModel }) { const { transactionRecovery, transactionError, transactionSteps, transactionStatus, authenticated } = model; return (<>{authenticated && transactionRecovery ? (
        <RecoveryNotice model={model} />
      ) : null}
      {authenticated && (transactionError || transactionStatus || transactionSteps.length > 0) ? (
        <TransactionMessages model={model} />
      ) : null}</>); }

function RecoveryNotice({ model }: { model: WorkspaceModel }) {
  const { transactionBusy, transactionRecovery, recoverTransaction } = model;
  if (!transactionRecovery) return null;
  return (<aside aria-label="미확인 거래 복구" className="txn recover">
          <p>
            확인이 끝나지 않은 {transactionRecovery.kind === "deposit-approval" ? "토큰 승인" : "체인 거래"}가 있습니다:
            {" "}<code>{transactionRecovery.hash}</code>. {transactionRecovery.kind === "deposit-approval"
              ? "승인 해시를 확인한 뒤 프로젝트 입금을 위한 새 거래 서명을 요청합니다. 승인을 다시 보내지는 않습니다."
              : "저장된 거래 해시의 결과와 서버 반영 상태만 확인하며 새 서명이나 거래를 요청하지 않습니다."}
          </p>
          <Button disabled={transactionBusy} onClick={() => void recoverTransaction()} variant="neutral">
            {transactionBusy ? "거래 확인 중" : "거래 결과 복구"}
          </Button>
        </aside>);
}

function TransactionMessages({ model }: { model: WorkspaceModel }) {
  const { transactionError, transactionSteps, transactionStatus } = model;
  return (<div className="txn">
          {transactionStatus ? <p aria-live="polite" role="status">{transactionStatus}</p> : null}
          {transactionError ? <p role="alert">{transactionError}</p> : null}
          {transactionSteps.length ? (
            <ol aria-label="거래 진행 단계" className="steps">
              {transactionSteps.map((step) => <li key={step.id}>{step.label}</li>)}
            </ol>
          ) : null}
        </div>);
}
