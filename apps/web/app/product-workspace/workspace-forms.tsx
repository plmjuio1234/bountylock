"use client";

import { Button, Input, Panel } from "../../components/ui";
import { MAX_REVIEWERS, type ProjectCategory, type ProjectFields, majorityThreshold, projectCategories, shortAddress } from "./shared";

import type { WorkspaceModel } from "./use-workspace-model";

const templateText = (category: ProjectCategory) => JSON.stringify(projectCategories[category].template, null, 2);

function withCategory(current: ProjectFields, category: ProjectCategory): ProjectFields {
  const untouched = current.conditions.trim() === "{}" || current.conditions === templateText(current.category);
  return { ...current, category, conditions: untouched ? templateText(category) : current.conditions };
}

function withReviewers(current: ProjectFields, reviewers: ProjectFields["reviewers"]): ProjectFields {
  const sizeChanged = reviewers.length !== current.reviewers.length;
  const threshold = sizeChanged ? majorityThreshold(reviewers.length) : Math.min(current.threshold, reviewers.length);
  return { ...current, reviewers, threshold };
}

export function WorkspaceForms({ model }: { model: WorkspaceModel }) {
  if (!model.authenticated) return null;
  return (
    <div className="forms">
      <ProjectCreation model={model} />
      <ReportSubmission model={model} />
    </div>
  );
}

function ProjectCreation({ model }: { model: WorkspaceModel }) {
  const { sendingTransaction, projectActionError, projectActionStatus, projectDraft, projectFields, setProjectFields, transactionBusy, projectActionBusy, createProject, recoverProjectCreation } = model;
  return (<details className="bl-product__create-project">
                  <summary>새 프로젝트 만들기</summary>
              {projectDraft ? (
                    <Panel eyebrow="거래 복구" title="저장된 프로젝트 생성 거래 복구">
                      <p>
                        저장된 거래 해시 {shortAddress(projectDraft.txHash)}와 서버 등록 상태를 확인합니다.
                        체인 영수증과 서버 확인이 끝나기 전까지 프로젝트 생성을 확정하지 않으며 새 거래는 보내지 않습니다.
                      </p>
                      <Button disabled={sendingTransaction || projectActionBusy} onClick={() => void recoverProjectCreation()} variant="primary">
                        생성 결과 복구
                      </Button>
                    </Panel>
                  ) : (
                    <form className="bl-product__form" onSubmit={(event) => void createProject(event)}>
                      <label className="bl-product__textarea-label">
                        서비스 유형
                        <select
                          onChange={(event) => {
                            const category = event.target.value as ProjectCategory;
                            setProjectFields((current) => withCategory(current, category));
                          }}
                          value={projectFields.category}
                        >
                          {(Object.keys(projectCategories) as ProjectCategory[]).map((key) => (
                            <option key={key} value={key}>{projectCategories[key].label}</option>
                          ))}
                        </select>
                      </label>
                      <Input
                        label="프로젝트 이름"
                        maxLength={160}
                        onChange={(event) => setProjectFields((current) => ({ ...current, title: event.target.value }))}
                        required
                        value={projectFields.title}
                      />
                      <label className="bl-product__textarea-label">
                        설명
                        <textarea
                          maxLength={5000}
                          onChange={(event) => setProjectFields((current) => ({ ...current, description: event.target.value }))}
                          rows={3}
                          value={projectFields.description}
                        />
                      </label>
                      <label className="bl-product__textarea-label">
                        프로젝트 조건 (JSON 객체)
                        <textarea
                          autoCapitalize="off"
                          autoCorrect="off"
                          onChange={(event) => setProjectFields((current) => ({ ...current, conditions: event.target.value }))}
                          rows={4}
                          spellCheck={false}
                          value={projectFields.conditions}
                        />
                      </label>
                      {projectFields.reviewers.map((reviewer, index) => (
                        <div className="bl-product__reviewer-slot" key={reviewer.key}>
                          <Input
                            autoCapitalize="off"
                            autoComplete="off"
                            label={`검토자 ${index + 1} 지갑 주소`}
                            onChange={(event) => setProjectFields((current) => ({
                              ...current,
                              reviewers: current.reviewers.map((slot) => slot.key === reviewer.key ? { ...slot, address: event.target.value } : slot),
                            }))}
                            placeholder="0x…"
                            required
                            value={reviewer.address}
                          />
                          {projectFields.reviewers.length > 1 ? (
                            <Button
                              onClick={() => setProjectFields((current) => withReviewers(current, current.reviewers.filter((slot) => slot.key !== reviewer.key)))}
                              variant="neutral"
                            >
                              검토자 {index + 1} 삭제
                            </Button>
                          ) : null}
                        </div>
                      ))}
                      {projectFields.reviewers.length < MAX_REVIEWERS ? (
                        <Button
                          onClick={() => setProjectFields((current) => withReviewers(current, [...current.reviewers, { key: crypto.randomUUID(), address: "" }]))}
                          variant="neutral"
                        >
                          검토자 추가 (최대 {MAX_REVIEWERS}명)
                        </Button>
                      ) : null}
                      <label className="bl-product__textarea-label">
                        승인 기준
                        <select
                          onChange={(event) => {
                            const threshold = Number(event.target.value);
                            setProjectFields((current) => ({ ...current, threshold }));
                          }}
                          value={projectFields.threshold}
                        >
                          {Array.from({ length: projectFields.reviewers.length }, (_, i) => i + 1).map((count) => (
                            <option key={count} value={count}>
                              검토자 {projectFields.reviewers.length}명 중 {count}명 승인 시 지급
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="bl-product__check">
                        <input
                          checked={projectFields.isPublic}
                          onChange={(event) => {
                            const isPublic = event.target.checked;
                            setProjectFields((current) => ({ ...current, isPublic }));
                          }}
                          type="checkbox"
                        />
                        공개 보드에 게시 (제출물 내용과 자금 내역은 공개하지 않음)
                      </label>
                      <Button disabled={sendingTransaction || transactionBusy || projectActionBusy} type="submit" variant="primary">
                        {sendingTransaction ? "지갑 확인 중" : "프로젝트 생성"}
                      </Button>
                      {projectActionStatus ? <p aria-live="polite" role="status">{projectActionStatus}</p> : null}
                      {projectActionError ? <p role="alert">{projectActionError}</p> : null}
                    </form>
                  )}
                </details>);
}

function ReportSubmission({ model }: { model: WorkspaceModel }) {
  const { reportProjectId, setReportProjectId, reportFields, setReportFields, reportFileInput, reportActionError, reportActionStatus, submittingReport, recoveryFile, setRecoveryFile, recoveryFileInput, selectedProject, pendingReportId, submitReport, recoverReportAttachment, verifyReportRecovery } = model;
  return (<details className="bl-product__create-project">
                  <summary>새 비공개 제보 작성</summary>
                  <form className="bl-product__form" onSubmit={(event) => void submitReport(event)}>
                    <Input
                      autoCapitalize="off"
                      autoComplete="off"
                      autoCorrect="off"
                      hint="제보할 프로젝트의 ID를 입력해 주세요."
                      label="프로젝트 ID"
                      maxLength={66}
                      minLength={66}
                      onChange={(event) => setReportProjectId(event.target.value)}
                      pattern="0x[0-9a-fA-F]{64}"
                      placeholder="0x + 64자리 16진수"
                      required
                      spellCheck={false}
                      value={reportProjectId || selectedProject?.id || ""}
                    />
                    <Input
                      label="제보 제목"
                      maxLength={200}
                      onChange={(event) => setReportFields((current) => ({ ...current, title: event.target.value }))}
                      required
                      value={reportFields.title}
                    />
                    <label className="bl-product__textarea-label">
                      비공개 제보 내용
                      <textarea
                        maxLength={100000}
                        onChange={(event) => setReportFields((current) => ({ ...current, text: event.target.value }))}
                        required
                        rows={5}
                        value={reportFields.text}
                      />
                    </label>
                    <label className="bl-product__textarea-label">
                      첨부 파일
                      <input
                        ref={reportFileInput}
                        type="file"
                      />
                    </label>
                    <Button disabled={submittingReport || Boolean(pendingReportId)} type="submit" variant="primary">
                      {submittingReport ? "저장 중" : "비공개 제보 제출"}
                    </Button>
                    {reportActionStatus ? <p aria-live="polite" role="status">{reportActionStatus}</p> : null}
                    {reportActionError ? <p role="alert">{reportActionError}</p> : null}
                  </form>
                  {pendingReportId ? (
                    <div className="bl-product__form">
                      <p>제보 저장 후 첨부 확인이 끝나지 않은 항목이 있습니다: <code>{shortAddress(pendingReportId)}</code></p>
                      <Button disabled={submittingReport} onClick={() => void verifyReportRecovery()} variant="neutral">
                        첨부 없이 제보 저장 확인
                      </Button>
                      <label className="bl-product__textarea-label">
                        복구할 첨부 파일
                        <input
                          ref={recoveryFileInput}
                          onChange={(event) => setRecoveryFile(event.target.files?.[0] ?? null)}
                          type="file"
                        />
                      </label>
                      <Button disabled={submittingReport || !recoveryFile} onClick={() => void recoverReportAttachment()} variant="neutral">
                        저장된 제보에 첨부 추가
                      </Button>
                    </div>
                  ) : null}
                </details>);
}
