"use client";

import { useState } from "react";
import {
  AttachmentRow,
  Button,
  Icon,
  Input,
  JoinedGroup,
  Panel,
  RegisterPanel,
  Select,
  SectionHeading,
  StatusBadge,
  Tabs,
  type TabItem,
} from "../../../components/ui";

const examples: TabItem[] = [
  {
    value: "all",
    label: "전체",
    count: 3,
    panel: (
      <ul className="bl-showcase__report-list">
        <li className="bl-showcase__report bl-showcase__report--selected">
          <span className="bl-showcase__report-number">01</span>
          <div>
            <strong>인증 우회 가능성</strong>
            <p>#BR-2025-002 · 2025년 4월 10일</p>
          </div>
          <div className="bl-showcase__report-side">
            <StatusBadge kind="pending">검토 중</StatusBadge>
            <span>잠금 300 BLT</span>
          </div>
        </li>
        <li className="bl-showcase__report">
          <span className="bl-showcase__report-number">02</span>
          <div>
            <strong>관리자 정보 노출</strong>
            <p>#BR-2025-001 · 2025년 4월 12일</p>
          </div>
          <div className="bl-showcase__report-side">
            <StatusBadge kind="received">접수</StatusBadge>
            <span>잠금 없음</span>
          </div>
        </li>
        <li className="bl-showcase__report">
          <span className="bl-showcase__report-number">03</span>
          <div>
            <strong>리다이렉트 검증 누락</strong>
            <p>#BR-2025-003 · 2025년 4월 9일</p>
          </div>
          <div className="bl-showcase__report-side">
            <StatusBadge kind="rejected">반려</StatusBadge>
            <span>잠금 해제</span>
          </div>
        </li>
      </ul>
    ),
  },
  {
    value: "received",
    label: "접수",
    count: 1,
    panel: <p className="bl-showcase__tab-copy">접수 상태 예시 · 관리자 정보 노출</p>,
  },
  {
    value: "pending",
    label: "검토 중",
    count: 1,
    panel: <p className="bl-showcase__tab-copy">검토 중 예시 · 인증 우회 가능성</p>,
  },
  {
    value: "rejected",
    label: "반려",
    count: 1,
    panel: <p className="bl-showcase__tab-copy">반려 상태 예시 · 리다이렉트 검증 누락</p>,
  },
];

const sortOptions = [
  { label: "최신순", value: "newest" },
  { label: "오래된 순", value: "oldest" },
];

const categoryOptions = [
  { label: "인증 및 권한", value: "auth" },
  { label: "스마트 컨트랙트", value: "contract" },
  { label: "데이터 노출", value: "data" },
];

export function Showcase() {
  const [saved, setSaved] = useState(false);

  return (
    <div className="bl-ui bl-showcase">
      <header className="bl-showcase__topbar">
        <a aria-label="BountyLock design foundation" className="bl-showcase__brand" href="#top">
          <span className="bl-showcase__mark">b</span>
          <span>BountyLock</span>
        </a>
        <span className="bl-showcase__divider" aria-hidden="true" />
        <p>UI foundation</p>
        <span className="bl-showcase__dev-tag">DEVELOPMENT ONLY</span>
      </header>

      <main className="bl-showcase__main" id="top">
        <section aria-labelledby="bl-showcase-title" className="bl-showcase__intro">
          <div>
            <p className="bl-eyebrow">DESIGN FOUNDATION / 2026</p>
            <h1 id="bl-showcase-title">Workspace primitives</h1>
            <p>
              Reference-derived controls, evidence surfaces, and reviewer states. Sample
              content on this page is development-only.
            </p>
          </div>
          <span className="bl-showcase__reference-size">REFERENCE 1586 × 992</span>
        </section>

        <div className="bl-showcase__layout">
          <section aria-labelledby="bl-report-title" className="bl-showcase__list-column">
            <SectionHeading
              aside={<StatusBadge kind="pending">검토 중 1</StatusBadge>}
              description="프로젝트의 보안 제보를 검토하고 관리합니다."
              id="bl-report-title"
              title="제보함"
            />

            <JoinedGroup className="bl-joined-group--controls" label="제보 검색 및 정렬">
              <Input
                label="제보 검색"
                leading={<Icon name="search" />}
                placeholder="제목, 내용으로 검색"
                type="search"
                visuallyHiddenLabel
              />
              <Select
                label="정렬"
                options={sortOptions}
                defaultValue="newest"
                visuallyHiddenLabel
              />
            </JoinedGroup>

            <Tabs items={examples} label="제보 상태 필터" />
          </section>

          <section aria-labelledby="bl-detail-title" className="bl-showcase__detail-column">
            <header className="bl-showcase__detail-heading">
              <p className="bl-showcase__metadata">#BR-2025-002&nbsp; | &nbsp;2025년 4월 10일 14:22</p>
              <div className="bl-showcase__title-row">
                <h2 id="bl-detail-title">인증 우회 가능성</h2>
                <StatusBadge kind="pending">검토 중</StatusBadge>
              </div>
              <p>특정 조건에서 인증을 우회할 수 있는 문제입니다.</p>
            </header>

            <Panel
              className="bl-showcase__reserve-panel"
              footer={
                <p className="bl-showcase__reserve-rule">
                  승인 2표 시 지급 <span>|</span> 거절 2표 시 잠금 해제 · 사용 가능 잔액 복귀
                </p>
              }
              variant="reserve"
            >
              <div className="bl-showcase__reserve-content">
                <Icon name="lock" size={42} />
                <div>
                  <p className="bl-eyebrow">ESCROW RESERVE</p>
                  <p>에스크로 보관</p>
                  <strong>300 BLT</strong>
                </div>
                <div className="bl-showcase__reserve-state">
                  <StatusBadge kind="pending">보관 중</StatusBadge>
                </div>
              </div>
            </Panel>

            <section aria-labelledby="bl-reviewers-title" className="bl-showcase__composition">
              <SectionHeading id="bl-reviewers-title" title="검토자 (3명)" />
              <JoinedGroup className="bl-joined-group--cells" label="검토자 3명">
                <article className="bl-showcase__reviewer">
                  <span className="bl-showcase__avatar">
                    <Icon name="user" size={24} />
                  </span>
                  <div>
                    <strong>검토자 1</strong>
                    <StatusBadge kind="approved">승인</StatusBadge>
                    <small>2025년 4월 11일 10:03</small>
                  </div>
                </article>
                <article className="bl-showcase__reviewer">
                  <span className="bl-showcase__avatar">
                    <Icon name="user" size={24} />
                  </span>
                  <div>
                    <strong>검토자 2</strong>
                    <StatusBadge kind="pending">대기</StatusBadge>
                    <small>아직 투표하지 않음</small>
                  </div>
                </article>
                <article className="bl-showcase__reviewer">
                  <span className="bl-showcase__avatar">
                    <Icon name="user" size={24} />
                  </span>
                  <div>
                    <strong>검토자 3</strong>
                    <StatusBadge kind="pending">대기</StatusBadge>
                    <small>아직 투표하지 않음</small>
                  </div>
                </article>
              </JoinedGroup>
            </section>

            <section aria-labelledby="bl-attachment-title" className="bl-showcase__composition">
              <SectionHeading id="bl-attachment-title" title="첨부 파일" />
              <AttachmentRow
                fileName="poc-request.png"
                fileSize="128 KB"
                fileType="PNG"
                href="data:text/plain;charset=utf-8,Development-only+sample+attachment"
              />
            </section>

            <Panel className="bl-showcase__controls-panel" title="Primitive states">
              <div className="bl-showcase__buttons">
                <Button onClick={() => setSaved(!saved)} variant="primary">
                  {saved ? "Saved in showcase" : "Primary action"}
                </Button>
                <Button variant="neutral">Neutral action</Button>
                <Button variant="quiet">Quiet action</Button>
                <Button disabled variant="primary">
                  Disabled
                </Button>
              </div>
              <div className="bl-showcase__status-row" aria-label="Status variants">
                <StatusBadge kind="received">접수</StatusBadge>
                <StatusBadge kind="pending">검토 중</StatusBadge>
                <StatusBadge kind="approved">승인</StatusBadge>
                <StatusBadge kind="rejected">반려</StatusBadge>
              </div>
            </Panel>

            <RegisterPanel
              description="Project registration is presented as a reusable form surface; saving here changes showcase state only."
              title="프로젝트 등록"
              footer={
                <>
                  <Button
                    aria-live="polite"
                    onClick={() => setSaved(!saved)}
                    variant="primary"
                  >
                    {saved ? "Showcase saved" : "Register project"}
                  </Button>
                  <Button onClick={() => setSaved(false)} variant="neutral">
                    Clear example state
                  </Button>
                </>
              }
            >
              <Input label="프로젝트 이름" placeholder="예: 보안 연구 프로젝트" />
              <Select
                label="취약점 분류"
                options={categoryOptions}
                placeholder="분류 선택"
              />
            </RegisterPanel>
          </section>
        </div>
      </main>
    </div>
  );
}
