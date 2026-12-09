# BountyLock

블록체인 기반 버그바운티 보상 에스크로 서비스입니다. 프로젝트 주인이 보상금을 컨트랙트에 미리 맡겨 두고, 연구자가 취약점 보고서를 제출하면 지정된 심사자들의 투표 결과에 따라 보상이 지급되거나 예치금으로 돌아갑니다. 보상 지급 여부를 운영자가 아니라 컨트랙트 규칙이 정하는 것이 핵심입니다.

## 주요 기능

- **프로젝트 생성**: 심사자 1~7명과 승인 기준(예: 3명 중 2명)을 정해 등록합니다.
- **보상금 예치와 출금**: ERC-20 토큰을 컨트랙트에 예치합니다. 심사 중인 보고서에 걸린 보상금은 잠겨 있어 출금할 수 없습니다.
- **보고서 접수**: 보고서 본문과 첨부파일은 서버에 비공개로 저장하고, 체인에는 해시만 기록합니다.
- **심사 투표**: 승인 수가 기준을 채우면 연구자에게 바로 지급하고, 거절이 많아 기준을 채울 수 없게 되면 보상금을 예치금으로 돌려놓습니다.
- **기한 만료**: 기한이 지나도 결론이 나지 않은 보고서는 누구나 만료 처리할 수 있고, 보상금은 예치금으로 돌아갑니다.
- **공개 게시판**: 공개로 설정한 프로젝트를 분야별로 볼 수 있습니다.

## 구조

| 경로 | 내용 |
|---|---|
| `contracts/` | Solidity 컨트랙트와 테스트(Foundry). `BountyLock.sol`이 에스크로 본체, `LocalRewardToken.sol`은 로컬 테스트용 토큰 |
| `backend/` | PostgreSQL 마이그레이션, 컨트랙트 이벤트 동기화, 테스트, API 명세 |
| `apps/web/` | Next.js 웹 앱과 API 서버. 지갑 서명 로그인, 거래 준비, 보고서 저장 |
| `docs/` | 최종발표 자료 |

서버는 지갑 키를 보관하거나 대신 서명하지 않습니다. 거래 내용만 준비하고, 서명은 사용자 지갑이 합니다.

## 기술 스택

- 컨트랙트: Solidity 0.8.30, Foundry, OpenZeppelin Contracts 5.4.0
- 서버: Node.js, PostgreSQL
- 웹: Next.js 16, React 19, wagmi, viem

## 실행 방법

필요한 것: Node.js 26.9.0, npm 12.1.0, Docker Compose, Foundry(`forge`, `anvil`)

```sh
git clone --recursive https://github.com/plmjuio1234/bountylock.git
cd bountylock
npm ci
cp .env.example apps/web/.env.local
docker compose --env-file apps/web/.env.local up -d db
npm run db:migrate
```

다른 터미널에서 로컬 체인을 띄웁니다.

```sh
anvil --host 127.0.0.1 --port 8547 --chain-id 31337
```

컨트랙트를 배포합니다.

```sh
cd contracts
set -a; . ../apps/web/.env.local; set +a
forge script script/DeployBountyLock.s.sol:DeployBountyLock \
  --rpc-url http://127.0.0.1:8547 --broadcast
```

출력된 토큰·에스크로 주소가 `apps/web/.env.local`의 `REWARD_TOKEN_ADDRESS`, `BOUNTYLOCK_ADDRESS`와 다르면 바꿔 줍니다. 그다음 루트에서 앱을 실행합니다.

```sh
npm run dev
```

브라우저에서 <http://127.0.0.1:3001>을 엽니다. 지갑에는 RPC `http://127.0.0.1:8547`, 체인 ID `31337` 네트워크를 추가합니다.

## 테스트

```sh
npm test            # 백엔드 단위 테스트 + 컨트랙트 테스트(forge test)
npm run typecheck   # 웹 타입 검사
npm run lint        # 웹 린트
```

## 참고

`.env.example`에 들어 있는 개인키는 Anvil이 기본으로 만드는 공개된 테스트 계정 키입니다. 로컬 개발에서만 쓰고, 실제 네트워크나 자산에는 절대 쓰지 마세요.
