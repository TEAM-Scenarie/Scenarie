// 결제사(카드 자동결제)의 공통 모양. 결제사가 바뀌어도 구독 서비스(domains/billing)는 이 인터페이스만 쓴다.
// (AI 이미지 생성기 core/infra/ai/image-generator.ts와 같은 방식: 실제 구현과 키 없이 쓰는 가짜 구현을 갈아 끼운다)
//
//   toss : core/infra/payments/toss-payments.provider.ts  — 토스페이먼츠 자동결제(빌링). .env TOSS_SECRET_KEY가 있을 때
//   mock : core/infra/payments/mock-payment.provider.ts   — 키 없이 개발·테스트 (늘 같은 결과, 거절 카드 흉내 가능)
//   운영(production)인데 키가 없으면 결제를 끈다 (주입 값 null → 구독 API 503 BILLING_UNAVAILABLE, infra.module.ts)
//
// [자동결제(빌링)의 두 단계]  (토스페이먼츠 자동결제 문서의 흐름)
//   1) 카드 등록: 화면이 결제사 SDK로 카드 등록 창을 연다(customerKey 함께) → 성공하면 결제사가 화면을 successUrl로 돌려보내며
//      authKey를 준다 → 서버가 authKey + customerKey로 빌링키를 받는다 (issueBillingKey). 카드 번호는 우리 서버를 지나지 않는다.
//   2) 결제: 서버가 빌링키로 원하는 때 결제한다 (charge). 첫 달은 등록 직후, 그 뒤로는 갱신 점검이 달마다.
//
// [결과를 모르는 경우]  결제 요청을 보냈는데 응답이 끊기면(시간 초과·5xx) 결제가 됐는지 알 수 없다.
//   그때는 PaymentUnavailableError를 던지고, 부르는 쪽은 청구서를 PENDING으로 둔다. 나중에 getPayment(주문 번호)로 물어 정리한다.
//   같은 청구서는 같은 Idempotency-Key로 보내므로 다시 보내도 두 번 결제되지 않는다.

/** 주입 토큰. constructor(@Inject(PAYMENT_PROVIDER) private readonly pay: PaymentProvider | null). null = 결제 꺼짐 */
export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');

/** 화면에 보일 카드 요약. 카드사 이름과 끝 4자리만 (결제사가 가려서 준 번호의 끝 4글자, '*'가 섞일 수 있다) */
export interface CardSummary {
  company: string | null;
  last4: string | null;
}

export interface IssuedBillingKey {
  billingKey: string;
  card: CardSummary;
}

export interface ChargeRequest {
  orderId: string; // 우리 청구서 id (invoices.public_id). 결제사에서 주문 번호로 다시 찾을 때 쓴다
  amount: number; // 원
  orderName: string; // 결제 내역에 보이는 이름. 예: 'Scenarié PRO 1개월'
  customerKey: string;
}

/** 결제 결과. ok: false = 카드사·결제사가 거절 (돈이 나가지 않음, 다른 카드로 다시 하면 됨) */
export type ChargeResult =
  | { ok: true; paymentKey: string; approvedAt: Date; receiptUrl: string | null }
  | { ok: false; code: string; message: string };

/** 주문 번호로 다시 찾은 결제 (웹훅 확인·PENDING 정리). NOT_FOUND = 결제사에 그 주문이 없음 (요청이 닿지 않았다) */
export interface PaymentLookup {
  status: 'DONE' | 'CANCELED' | 'FAILED' | 'NOT_FOUND' | 'OTHER';
  paymentKey: string | null;
  approvedAt: Date | null;
  receiptUrl: string | null;
  canceledKrw: number; // 이 결제에서 지금까지 취소(환불)된 금액 합. 일부 환불이면 status는 DONE이고 이 값만 0보다 크다
}

export interface PaymentProvider {
  readonly kind: 'toss' | 'mock';
  /** 화면이 카드 등록 창을 열 때 쓰는 공개 키 (mock은 null: 화면은 '테스트 결제' 확인 창을 띄운다) */
  readonly clientKey: string | null;
  /** 카드 등록 결과(authKey)로 빌링키 받기. 거절이면 PaymentDeclinedError, 연결 실패면 PaymentUnavailableError */
  issueBillingKey(authKey: string, customerKey: string): Promise<IssuedBillingKey>;
  /** 빌링키로 결제. 거절은 { ok: false }, 결과를 모르면 PaymentUnavailableError */
  charge(billingKey: string, req: ChargeRequest, idempotencyKey: string): Promise<ChargeResult>;
  /** 결제 취소(환불). amount를 비우면 전액. 실패하면 PaymentDeclinedError·PaymentUnavailableError */
  cancel(
    paymentKey: string,
    reason: string,
    amount?: number,
    idempotencyKey?: string,
  ): Promise<void>;
  /** 주문 번호(우리 청구서 id)로 결제 상태 다시 읽기 */
  getPayment(orderId: string): Promise<PaymentLookup>;
}

/** 결제사가 요청을 거절함 (잘못된 카드·인증 만료 등). message는 결제사가 준 사람이 읽는 문장 */
export class PaymentDeclinedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** 결제사에 닿지 못했거나 응답을 읽지 못함 (결과를 모름) */
export class PaymentUnavailableError extends Error {}
