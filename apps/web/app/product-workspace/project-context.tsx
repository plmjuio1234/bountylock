"use client";

import { Button, Input, Panel } from "../../components/ui";
import { Project, WorkspaceSection, shortAddress, formatTokenAmount, formatDate } from "./shared";

export function ProjectContext({
  amountValue,
  financeEditable,
  onAmountChange,
  onDeposit,
  onWithdraw,
  project,
  section,
  transactionsLocked,
  transactionBusy,
  tokenDecimals,
  tokenSymbol,
}: ProjectContextProps) {
  const isFunds = section === "funds";
  return (
    <Panel
      eyebrow={isFunds ? "프로젝트 금고" : section === "settings" ? "프로젝트 설정" : "프로젝트"}
      title={isFunds ? "사용 가능 잔액과 보관 잔액" : project.title}
      variant={isFunds ? "reserve" : "standard"}
    >
      {isFunds ? <ProjectFunds amountValue={amountValue} financeEditable={financeEditable} onAmountChange={onAmountChange} onDeposit={onDeposit} onWithdraw={onWithdraw} project={project} transactionsLocked={transactionsLocked} transactionBusy={transactionBusy} tokenDecimals={tokenDecimals} tokenSymbol={tokenSymbol} /> : <ProjectMetadata project={project} />}
    </Panel>
  );
}


type ProjectContextProps = {
  amountValue: string;
  financeEditable: boolean;
  onAmountChange: (value: string) => void;
  onDeposit: () => void;
  onWithdraw: () => void;
  project: Project;
  section: WorkspaceSection;
  transactionsLocked: boolean;
  transactionBusy: boolean;
  tokenDecimals: number;
  tokenSymbol: string;
};

function ProjectFunds({ amountValue, financeEditable, onAmountChange, onDeposit, onWithdraw, project, transactionsLocked, transactionBusy, tokenDecimals, tokenSymbol }: Pick<ProjectContextProps, "amountValue" | "financeEditable" | "onAmountChange" | "onDeposit" | "onWithdraw" | "project" | "transactionsLocked" | "transactionBusy" | "tokenDecimals" | "tokenSymbol">) { return ((
        <>
          <dl className="bl-product__financials">
            <div>
              <dt>사용 가능</dt>
              <dd>{project.availableBalance === null ? "—" : formatTokenAmount(project.availableBalance, tokenDecimals)} {tokenSymbol}</dd>
            </div>
            <div>
              <dt>에스크로 보관</dt>
              <dd>{project.reservedBalance === null ? "—" : formatTokenAmount(project.reservedBalance, tokenDecimals)} {tokenSymbol}</dd>
            </div>
          </dl>
          {financeEditable ? (
            <div className="bl-product__form">
              <Input
                disabled={transactionBusy || transactionsLocked}
                inputMode="decimal"
                label={`수량 (${tokenSymbol})`}
                onChange={(event) => onAmountChange(event.target.value)}
                placeholder="예: 12.5"
                value={amountValue}
              />
              <Button disabled={transactionBusy || transactionsLocked} onClick={onDeposit} variant="primary">
                {transactionBusy ? "거래 확인 중" : "승인 후 프로젝트에 입금"}
              </Button>
              <Button disabled={transactionBusy || transactionsLocked} onClick={onWithdraw} variant="neutral">
                사용 가능 금액 출금
              </Button>
            </div>
          ) : (
            <p>입금과 출금은 프로젝트 소유자만 요청할 수 있습니다.</p>
          )}
        </>
      )); }

function ProjectMetadata({ project }: Pick<ProjectContextProps, "project">) { return ((
        <>
          <p>{project.description}</p>
          <dl className="bl-product__project-facts">
            <div>
              <dt>프로젝트 ID</dt>
              <dd><code>{project.id}</code></dd>
            </div>
            <div>
              <dt>소유자</dt>
              <dd><code>{shortAddress(project.owner)}</code></dd>
            </div>
            <div>
              <dt>지정 검토자</dt>
              <dd>{project.reviewers.map(shortAddress).join(" · ")}</dd>
            </div>
            <div>
              <dt>생성 시각</dt>
              <dd>{formatDate(project.createdAt)}</dd>
            </div>
          </dl>
        </>
      )); }
