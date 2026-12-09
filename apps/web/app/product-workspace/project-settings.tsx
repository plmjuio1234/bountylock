"use client";

import { useState } from "react";
import { Button, Input, Panel } from "../../components/ui";
import { Project, type ProjectCategory, formatDate, errorMessage, projectCategories } from "./shared";

export function ProjectSettings({
  busy,
  error: actionError,
  onSave,
  project,
  status,
}: {
  busy: boolean;
  error: string | null;
  onSave: (values: Pick<Project, "title" | "description" | "conditions" | "category" | "isPublic">) => void;
  project: Project;
  status: string | null;
}) {
  const [title, setTitle] = useState(() => project.title);
  const [description, setDescription] = useState(() => project.description);
  const [conditions, setConditions] = useState(() => JSON.stringify(project.conditions, null, 2));
  const [category, setCategory] = useState<ProjectCategory>(() => project.category);
  const [isPublic, setIsPublic] = useState(() => project.isPublic);
  const [error, setError] = useState<string | null>(null);

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      const parsed: unknown = JSON.parse(conditions);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("조건은 JSON 객체여야 합니다.");
      }
      setError(null);
      onSave({ title: title.trim(), description, conditions: parsed as Record<string, unknown>, category, isPublic });
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  return (
    <Panel eyebrow="프로젝트 설정" title="프로젝트 정보 수정">
      <dl aria-label="변경할 수 없는 프로젝트 정보" className="bl-product__project-facts">
        <div>
          <dt>프로젝트 ID</dt>
          <dd><code>{project.id}</code></dd>
        </div>
        <div>
          <dt>소유자 지갑</dt>
          <dd><code>{project.owner}</code></dd>
        </div>
        <div>
          <dt>지정 검토자 · {project.reviewers.length}명 중 {project.threshold}명 승인 시 지급</dt>
          <dd>
            <ol className="bl-product__reviewer-addresses">
              {project.reviewers.map((reviewer, index) => (
                <li key={reviewer}>
                  <span>검토자 {index + 1}</span>
                  <code>{reviewer}</code>
                </li>
              ))}
            </ol>
          </dd>
        </div>
        <div>
          <dt>생성 시각</dt>
          <dd>{formatDate(project.createdAt)}</dd>
        </div>
      </dl>
      <form className="bl-product__form" onSubmit={submit}>
        <label className="bl-product__textarea-label">
          서비스 유형
          <select onChange={(event) => setCategory(event.target.value as ProjectCategory)} value={category}>
            {(Object.keys(projectCategories) as ProjectCategory[]).map((key) => (
              <option key={key} value={key}>{projectCategories[key].label}</option>
            ))}
          </select>
        </label>
        <label className="bl-product__check">
          <input checked={isPublic} onChange={(event) => setIsPublic(event.target.checked)} type="checkbox" />
          공개 보드에 게시
        </label>
        <Input
          label="프로젝트 이름"
          maxLength={160}
          onChange={(event) => setTitle(event.target.value)}
          required
          value={title}
        />
        <label className="bl-product__textarea-label">
          설명
          <textarea maxLength={5000} onChange={(event) => setDescription(event.target.value)} rows={5} value={description} />
        </label>
        <label className="bl-product__textarea-label">
          프로젝트 조건 (JSON 객체)
          <textarea
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(event) => setConditions(event.target.value)}
            rows={7}
            spellCheck={false}
            value={conditions}
          />
        </label>
        {error || actionError ? <p role="alert">{error ?? actionError}</p> : null}
        {status ? <p aria-live="polite" role="status">{status}</p> : null}
        <Button disabled={busy} type="submit" variant="primary">
          {busy ? "저장 중" : "프로젝트 정보 저장"}
        </Button>
      </form>
    </Panel>
  );
}
