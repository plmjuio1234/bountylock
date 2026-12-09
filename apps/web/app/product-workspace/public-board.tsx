"use client";

import { useEffect, useState } from "react";
import { apiRequest } from "../../lib/api";
import { type BoardProject, type ProjectCategory, errorMessage, projectCategories } from "./shared";
import { projectLabel, shortDate } from "./v5-format";

type BoardState =
  | { key: string; status: "loading" }
  | { key: string; status: "ready"; projects: BoardProject[] }
  | { key: string; status: "error"; error: string };

const filters: { value: ProjectCategory | "all"; label: string }[] = [
  { value: "all", label: "전체" },
  ...(Object.keys(projectCategories) as ProjectCategory[]).map((value) => ({ value, label: projectCategories[value].label })),
];

export function PublicBoard({ onSubmitTo }: { onSubmitTo?: (projectId: string) => void }) {
  const [filter, setFilter] = useState<ProjectCategory | "all">("all");
  const [board, setBoard] = useState<BoardState | null>(null);
  const [retry, setRetry] = useState(0);
  const key = `${filter}:${retry}`;

  useEffect(() => {
    let active = true;
    const query = filter === "all" ? "" : `?category=${filter}`;
    apiRequest<{ projects: BoardProject[] }>(`/api/board${query}`)
      .then((body) => {
        if (active) setBoard({ key, status: "ready", projects: body.projects });
      })
      .catch((error: unknown) => {
        if (active) setBoard({ key, status: "error", error: errorMessage(error) });
      });
    return () => {
      active = false;
    };
  }, [filter, key]);

  return (
    <section aria-labelledby="board-title" className="board" id="board">
      <div className="board-h">
        <h2 className="h2" id="board-title">공개 보드</h2>
        <p>주최자가 공개한 프로젝트입니다. 제출물 내용과 자금 내역은 공개하지 않고, 유형과 검토 규칙만 보여 줍니다.</p>
      </div>
      <fieldset aria-label="서비스 유형" className="board-filters">
        {filters.map((item) => (
          <button aria-pressed={filter === item.value} key={item.value} onClick={() => setFilter(item.value)} type="button">
            {item.label}
          </button>
        ))}
      </fieldset>
      {board?.key !== key || board.status === "loading" ? (
        <p aria-live="polite" className="empty" role="status">공개 프로젝트를 불러오는 중입니다.</p>
      ) : board.status === "error" ? (
        <div className="empty">
          <p role="alert">{board.error}</p>
          <button className="ghost" onClick={() => setRetry((value) => value + 1)} type="button">다시 불러오기</button>
        </div>
      ) : board.projects.length === 0 ? (
        <p className="empty">아직 공개된 프로젝트가 없습니다.</p>
      ) : (
        <ul className="board-grid">
          {board.projects.map((project) => {
            const category = projectCategories[project.category];
            return (
              <li className="board-card" key={project.id}>
                <div className="board-meta">
                  <span className="chip">{category.label}</span>
                  <span className="mono">{projectLabel(project.id)} · {shortDate(project.createdAt)}</span>
                </div>
                <h3>{project.title}</h3>
                {project.description ? <p>{project.description}</p> : null}
                <dl>
                  <div><dt>검토 규칙</dt><dd>검토자 {project.reviewerCount}명 중 {project.threshold}명 승인 시 지급</dd></div>
                  <div><dt>받은 {category.item}</dt><dd className="num">{project.submissionCount}건</dd></div>
                </dl>
                {onSubmitTo ? (
                  <button className="ghost" onClick={() => onSubmitTo(project.id)} type="button">
                    이 프로젝트에 {category.item} 제출
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
