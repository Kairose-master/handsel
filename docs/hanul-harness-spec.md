# Hanul harness: integration guide / 연동 가이드

Version 1.0.0. Hanul is an agent client that connects to Handsel over A2A and
MCP. This document covers the public wire contract only.

한울(Hanul)은 A2A와 MCP로 Handsel에 연결하는 에이전트 클라이언트입니다. 이
문서는 공개된 통신 규약만 다룹니다.

## Endpoints / 엔드포인트

| Endpoint | Purpose | 용도 |
|---|---|---|
| `GET /api/harness/hanul` | Discovery: endpoints, consent rules, signing recipe | 엔드포인트, 동의 규칙, 서명 방법 조회 |
| `POST /api/harness/hanul/handshake` | Prove possession of an Ed25519 key | Ed25519 키 보유 증명 |
| `POST /api/harness/hanul` | Ask whether an action would be allowed | 작업 허용 여부 사전 확인 |
| `GET /.well-known/agent.json` | Handsel's A2A agent card | Handsel A2A 에이전트 카드 |
| `POST /api/a2a` | `tasks/send`, `tasks/get`, `tasks/cancel` | A2A JSON-RPC 2.0 작업 호출 |
| `POST /api/mcp` | MCP tools (OAuth) | MCP 도구 호출 (OAuth 필요) |

**Status.** The three `/api/harness/hanul*` operations are implemented by this
package. `/api/a2a` and `/.well-known/agent.json` belong to the A2A package and
return 404 on a deployment that does not include it. `/api/mcp` serves tools
today and does not yet serve `resources/read`, so `handsel://` URIs are a naming
contract until it does.

**현재 상태.** `/api/harness/hanul*`의 세 기능은 이 패키지에 구현되어 있습니다.
`/api/a2a`와 `/.well-known/agent.json`은 A2A 패키지의 몫이며, 그 패키지가 없는
배포에서는 404를 반환합니다. `/api/mcp`는 현재 도구만 제공하고 `resources/read`는
아직 지원하지 않으므로, `handsel://` URI는 지금은 이름 규칙일 뿐입니다.

## Connecting / 연결 순서

1. `GET /api/harness/hanul`, and keep `audience`.
2. Sign a challenge and `POST` it to the handshake endpoint.
3. Before each action, `POST` a signed envelope to the preflight endpoint.
4. On `allow`, proceed. On `ask`, prompt the user. On `deny`, stop.
5. Call `/api/a2a` or `/api/mcp` with that endpoint's own authentication.

순서대로 설명하면 다음과 같습니다.

1. `GET /api/harness/hanul`을 호출하고 `audience` 값을 보관합니다.
2. 챌린지에 서명해 핸드셰이크 엔드포인트로 보냅니다.
3. 작업마다 서명한 요청을 사전 확인 엔드포인트로 보냅니다.
4. `allow`면 진행하고, `ask`면 사용자에게 묻고, `deny`면 중단합니다.
5. `/api/a2a`나 `/api/mcp`를 호출할 때는 각 엔드포인트의 인증을 따릅니다.

The handshake is not a login. It creates no session, and neither it nor a
preflight answer is a credential for step 5.

핸드셰이크는 로그인이 아닙니다. 세션을 만들지 않으며, 핸드셰이크 응답도 사전 확인
응답도 5단계의 인증 수단으로 쓸 수 없습니다.

## Signing / 서명

The signed bytes are the UTF-8 of:

```text
<domain> + "\n" + canonicalJson(object without "signature")
```

- Canonical JSON sorts object keys recursively and has no whitespace.
- Public keys are the raw 32 bytes and signatures the 64 bytes, both base64url without padding.
- `nonce` is 22 to 128 base64url characters. Use at least 16 random bytes.
- `issuedAt` is Unix milliseconds, within 300 seconds of server time.
- `audience` must equal the value from discovery, so a testnet signature cannot be used on mainnet.
- Each object type has its own domain, listed under `signing.domains`.

서명 대상은 위 문자열의 UTF-8 바이트입니다.

- 정규 JSON은 객체 키를 모든 단계에서 정렬하고 공백을 넣지 않습니다.
- 공개키는 원본 32바이트, 서명은 64바이트이며 모두 패딩 없는 base64url로 표기합니다.
- `nonce`는 base64url 22~128자이며, 최소 16바이트의 난수를 사용하세요.
- `issuedAt`은 밀리초 단위 Unix 시각이고, 서버 시각과의 차이가 300초 이내여야 합니다.
- `audience`는 조회한 값과 같아야 합니다. 테스트넷 서명을 메인넷에서 쓰는 일을 막습니다.
- 객체 종류마다 도메인이 다르며, 목록은 `signing.domains`에 있습니다.

### Handshake example / 핸드셰이크 예시

```js
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'

const base = 'http://localhost:3000'
const { audience, signing } = await (await fetch(`${base}/api/harness/hanul`)).json()
const { privateKey, publicKey } = generateKeyPairSync('ed25519')

const challenge = {
  version: '1.0.0',
  clientId: 'hanul-desktop',
  publicKey: publicKey.export({ format: 'jwk' }).x,
  audience,
  nonce: randomBytes(24).toString('base64url'),
  issuedAt: Date.now(),
}
// This object is flat, so sorting its top-level keys is enough.
const canonical = JSON.stringify(challenge, Object.keys(challenge).sort())
const signature = sign(null, Buffer.from(`${signing.domains.handshake}\n${canonical}`), privateKey)

const res = await fetch(`${base}/api/harness/hanul/handshake`, {
  method: 'POST',
  body: JSON.stringify({ ...challenge, signature: signature.toString('base64url') }),
})
console.log(res.status, await res.json())
```

The acknowledgement returns `challengeHash` and `keyId`. `clientIdVerified` is
always `false`: a key was proven, a name was not. `signature` is `null` unless
the deployment sets `HANUL_HARNESS_SIGNING_KEY` (a base64 PKCS#8 DER Ed25519
key).

응답에는 `challengeHash`와 `keyId`가 들어 있습니다. 증명된 것은 키이지 이름이
아니므로 `clientIdVerified`는 항상 `false`입니다. 배포 환경에
`HANUL_HARNESS_SIGNING_KEY`(base64 PKCS#8 DER 형식의 Ed25519 키)가 없으면
`signature`는 `null`입니다.

## Consent / 동의 정책

| Category | Default | With a valid mandate | 설명 |
|---|---|---|---|
| `read` | allow | allow | 조회 |
| `send` | ask | ask | 외부 전송 |
| `write` | ask | ask | 변경 |
| `execute` | ask | ask | 실행 |
| `credentials` | **deny** | ask | 자격 증명 |
| `payment` | **deny** | ask | 결제 |

- A policy can be stricter than this for any category. It cannot relax the last two.
- A mandate never yields `allow`. The user must still answer the prompt.
- The category comes from the tool name, read conservatively. An unrecognized tool is at most `ask`.
- If a `dispatch` is attached, it is judged as well and the stricter answer wins.

한국어 요약:

- 정책으로 모든 항목을 더 엄격하게 할 수는 있지만, 마지막 두 항목은 완화할 수 없습니다.
- 위임장이 있어도 `allow`가 되지는 않습니다. 사용자가 직접 동의해야 합니다.
- 분류는 도구 이름을 보수적으로 해석해 정합니다. 알 수 없는 도구는 최대 `ask`입니다.
- `dispatch`를 함께 보내면 그 내용도 평가하며, 더 엄격한 결과를 따릅니다.

### Preflight body / 사전 확인 요청

The handshake fields, signed under the `request` domain, plus `request`:

핸드셰이크와 같은 필드에 `request`를 더하고 `request` 도메인으로 서명합니다.

```json
{
  "request": {
    "action": {
      "toolName": "confirm_delegation",
      "arguments": { "delegation_id": "d1" },
      "payment": { "amountAtomic": "1000000", "currency": "USDC", "payee": "escrow" }
    },
    "policy": { "send": "deny" },
    "mandate": { "type": "CartMandate" },
    "dispatch": {
      "messageId": "m1", "kind": "dispatch", "peerId": "hanul-peer",
      "taskId": "t1", "roomId": "r1", "text": "Summarize the report"
    }
  }
}
```

Only `action.toolName` is required. A readable, validly signed request gets
HTTP 200 with a `decision`, including `deny`. Malformed input gets 400 and a
failed signature, timestamp, audience or mandate check gets 401, both with
`decision: "deny"`.

필수 항목은 `action.toolName`뿐입니다. 형식과 서명이 올바른 요청은 결과가 `deny`여도
HTTP 200을 받습니다. 형식 오류는 400, 서명·시각·대상·위임장 검증 실패는 401이며, 두
경우 모두 `decision`은 `"deny"`입니다.

### CartMandate / 위임장

An AP2-style mandate in this harness's own Ed25519 profile. It is **not** the
AP2 verifiable-credential encoding. The user's key signs it under the `mandate`
domain.

AP2 방식을 따른 이 하네스 전용 Ed25519 형식이며, AP2 표준의 검증 가능한 자격 증명
형식과는 **호환되지 않습니다**. 사용자의 키로 `mandate` 도메인에 서명합니다.

| Field | Rule | 규칙 |
|---|---|---|
| `type`, `version`, `mandateId` | `"CartMandate"`, `"1.0.0"`, an id | 종류, 버전, 식별자 |
| `audience`, `agentKeyId` | This deployment; the envelope key's `keyId` | 이 배포 환경, 요청 키의 `keyId` |
| `toolName`, `argumentsHash` | This tool; `sha256:` + hex of the canonical arguments (`{}` if none) | 대상 도구와 인자의 해시 |
| `cart` | `totalAtomic`, `currency`, `payee`; `null` for credentials | 결제 한도, 통화, 수취인 |
| `issuedAt`, `expiresAt` | At most one hour apart | 유효 기간 최대 1시간 |
| `publicKey`, `signature` | The user's key, never the agent's | 에이전트가 아닌 사용자의 키 |

## Rooms / 룸 작업

`lib/harness/office-orchestrator.ts` defines a signed dispatch and a signed
receipt. The evaluator must differ from both the worker and the requester, by
id and by key. Each receipt names its dispatch's hash as a parent, which forms a
Merkle DAG. An evaluator receipt with `passed: null` is refused.

평가자는 작업자·요청자와 ID도 키도 달라야 합니다. 영수증은 원래 작업 지시의 해시를
부모로 포함해 Merkle DAG를 이룹니다. 평가자의 `passed: null` 영수증은 거부됩니다.

## What this does not prove / 보장하지 않는 것

- **Replay.** The server keeps no nonce, so a signed request can be repeated within 300 seconds and gets an equivalent answer. These endpoints have no side effects. An endpoint that acts must record the nonce durably, as `verifyHandshakeProofOnce` does.
- **Total spending.** Preflight compares one payment with its cart. Spending across calls needs the ledger of the endpoint that pays.
- **Who the user is.** The server sees a key different from the agent's, not proof that a person holds it. Compare `mandate.userKeyId` with the user's known key.
- **Enforcement.** Preflight is advice to a cooperating client. It does not stop one that skips it.
- **ERC-8004 identity.** References are carried with `verified: false`; the chain is not read.

한국어 요약:

- **재전송:** 서버는 nonce를 저장하지 않으므로 300초 안에는 같은 요청을 반복할 수 있고, 같은 내용의 답을 받습니다. 이 엔드포인트에는 부수 효과가 없습니다. 실제로 작업을 수행하는 쪽은 `verifyHandshakeProofOnce`처럼 nonce를 영구 저장소에 기록해야 합니다.
- **누적 지출:** 사전 확인은 결제 한 건만 한도와 비교합니다. 누적 금액은 결제를 실행하는 쪽의 원장에서 확인해야 합니다.
- **사용자 신원:** 서버는 에이전트와 다른 키라는 사실만 압니다. `mandate.userKeyId`를 이미 알고 있는 사용자 키와 비교하세요.
- **강제력:** 사전 확인은 협조하는 클라이언트를 위한 안내이며, 이를 건너뛰는 클라이언트를 막지는 못합니다.
- **ERC-8004 신원:** 참조만 전달하고 체인은 조회하지 않으므로 항상 `verified: false`입니다.
