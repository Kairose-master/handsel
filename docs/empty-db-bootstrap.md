# 빈 Postgres에 전체 스키마 적용하기

`scripts/bootstrap-empty-db.mjs`는 빈 Postgres에 Handsel의 기본 스키마와 모든
마이그레이션을 적용하고, 코드가 기대하는 테이블·컬럼·인덱스가 빠졌는지 보고한다.

## 실행

저장소 의존성(devDependencies 포함)이 설치되어 있어야 한다.

```bash
# 값은 셸 기록에 남지 않게 넣는다. 채팅, 커밋, 로그에 붙이지 않는다.
read -rs BOOTSTRAP_DATABASE_URL && export BOOTSTRAP_DATABASE_URL
node scripts/bootstrap-empty-db.mjs
unset BOOTSTRAP_DATABASE_URL
```

- **`DATABASE_URL`은 일부러 읽지 않는다.** 운영 DB를 가리키는 셸이나 `.env`에서 실수로
  실행되는 것을 막기 위해서다.
- 연결 문자열은 출력하지 않는다. 연결에 실패하면 오류 코드만 보여준다.
- 성공하면 종료 코드 0, 실패나 누락이 있으면 1이다.

## 적용 순서

1. `scripts/migrate.mjs`의 기본 스키마
2. `scripts/migrations/*.sql`, 파일 이름순
   1. `20261229_runtime_tables.sql`: 코드가 첫 사용 때 만들던 테이블·컬럼·인덱스
   2. `20261229_trust_stack.sql`: 신뢰 스택 테이블 6개
3. 검사: `lib/db/schema.ts`의 선언, 그리고 `lib/`·`app/` 안의 런타임 DDL과 실제 DB를 비교

`docs/schema-bootstrap.sql` 대신 원본인 `scripts/migrate.mjs`를 쓴다. 생성된 문서 쪽은
뒤처져 있기 때문이다(아래 "대조 결과").

## 멱등성과 안전장치

- 모든 단계와 마지막 검사가 **한 트랜잭션**이다. SQL이 실패하거나 누락이 있으면 전부
  롤백되어 DB는 실행 전 상태로 남는다.
- 다시 실행하면 모든 파일을 다시 적용한다. 따라서 새 마이그레이션도 `IF NOT EXISTS`처럼
  반복 가능해야 하고, 파일 안에 `BEGIN`/`COMMIT`을 넣으면 안 된다(스크립트가 거부한다).
- 동시에 두 번 실행해도 advisory lock으로 차례대로 처리된다.
- `schema_bootstrap_log`에 파일 이름, SHA-256, 적용 시각을 남긴다. 이 표가 없는데 다른
  테이블이 이미 있는 DB는 거부한다. 기존 Neon DB에는 쓸 수 없다는 뜻이다.

## 대조 결과

`schema.ts`의 `pgTable` 46개와 `schema-trust.ts`의 6개, 모두 52개를 비교했다.

| 기준 | 빠져 있던 것 |
|---|---|
| `scripts/migrate.mjs` | 테이블 `ci_bounty_policies`, `redteam_origin_proofs`, `build_runs`; 컬럼 `job_specs.ci_check_signature`, `job_specs.redteam_objective`, `job_specs.office_owner_id`, `credit_scores.engine_version` |
| `docs/schema-bootstrap*.sql` | 위 항목과 `job_specs.split_spec` |
| 두 기준 모두 | `schema.ts`에는 없고 코드가 raw SQL로 쓰는 런타임 테이블(오피스, 세션, 결제, 메일, 작업 증명 등)과 그 인덱스 (`docs` 쪽에는 `ops_leases`만 있었음) |

모두 `20261229_runtime_tables.sql`에서 추가형으로 보완했다. 기존 SQL 파일은 바꾸지 않았다.
Durable Object와 D1이 쓰는 SQLite 스키마는 Postgres가 아니므로 제외했다.

## 검증 결과 (2026-12-29)

저장소 밖 임시 디렉터리에 받은 로컬 PostgreSQL 16.16에서 확인했다. Neon이나 다른 원격
DB에는 연결하지 않았다.

| 확인 | 결과 |
|---|---|
| 빈 DB에 첫 적용 | 성공. 테이블 128개(기록용 1개 포함), 누락 0, 타입·기본값·NULL 차이 0 |
| 같은 DB에 두 번째 적용 | 성공. 새 테이블 0개, 컬럼·인덱스·제약 스냅샷이 동일하고 넣어 둔 행도 유지 |
| 빈 DB에 동시에 두 번 실행 | 둘 다 성공, 결과 스키마 동일 |
| 마지막 마이그레이션이 실패할 때 | 종료 코드 1, 테이블 0개로 롤백 |
| 런타임 마이그레이션을 뺐을 때 | 누락 119건을 보고하고 롤백 |
| 다른 테이블이 있는 DB | 거부, 변경 없음 |
| `docs/schema-bootstrap.sql` 또는 `-single.sql` + 두 마이그레이션 | 기록 테이블을 빼면 항목 수가 같음 |
| 코드의 정적 raw SQL 318개를 `EXPLAIN` | 모두 통과 |

검증하지 않은 것: 문자열을 조립하는 동적 SQL 13개, Neon에서의 실행, 이 DB에 붙인 앱의
실제 동작.

## 스키마를 바꿀 때

`lib/`나 `app/`에 새 런타임 테이블·컬럼·인덱스를 넣고 마이그레이션을 빠뜨리면
`tests/empty-db-bootstrap.test.ts`가 실패한다. `node scripts/runtime-ddl.mjs`가 현재 DDL을
출력하므로 필요한 문장만 **새 마이그레이션 파일**에 옮긴다. 이미 적용된 파일은 고치지 않는다.

`pnpm db:migrate`와 관리자 마이그레이션 경로는 여전히 `scripts/migrate.mjs`만 실행한다.
`scripts/migrations/*.sql`은 적용하지 않는다.
