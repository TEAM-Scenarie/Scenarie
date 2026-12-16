// 토스페이먼츠 자동결제(빌링) 구현 (.env TOSS_SECRET_KEY가 있을 때, infra.module.ts).
//
//   빌링키 발급  POST /v1/billing/authorizations/issue   { authKey, customerKey }        → { billingKey, cardCompany, cardNumber, ... }
//   결제         POST /v1/billing/{billingKey}            { customerKey, amount, orderId, orderName } + Idempotency-Key → Payment
//   결제 조회    GET  /v1/payments/orders/{orderId}                                       → Payment (없으면 404 NOT_FOUND_PAYMENT)
//   결제 취소    POST /v1/payments/{paymentKey}/cancel    { cancelReason, cancelAmount? } + Idempotency-Key
//   인증: Authorization: Basic base64('시크릿 키:')  (시크릿 키 뒤에 콜론, 비밀번호 칸은 비움)
//   실패 응답: HTTP 4xx·5xx + { code, message } (message는 한국어 안내)
//
// [로그에 남기지 않는 것]  빌링키·authKey·시크릿 키·카드 번호. 빌링키는 주소(경로)에 들어가므로 실패를 남길 때도 경로를 찍지 않는다.
//
// [실제 키로 확인하지 못했다]  이 파일은 토스페이먼츠 공개 문서의 요청·응답 모양으로 썼고, 실제 가맹점 키로 돌려 보지 않았다.
//   가맹 계약 뒤 테스트 키(test_sk_…)로 카드 등록 → 첫 결제 → 취소를 한 번 돌려 보고 다른 칸이 있으면 여기만 고친다 (API 문서 '자동결제 구독').
import { Logger } from '@nestjs/common';
import {
  ChargeRequest,
  ChargeResult,
  IssuedBillingKey,
  PaymentDeclinedError,
  PaymentLookup,
  PaymentProvider,
  PaymentUnavailableError,
} from './payment-provider';

const BASE = 'https://api.tosspayments.com';
// 결제 승인은 보통 1~3초. 넘으면 결과를 모르는 것으로 보고 청구서를 PENDING으로 둔다 (조회로 정리)
const TIMEOUT_MS = 20_000;

type TossError = { code?: string; message?: string };
type TossPayment = {
  paymentKey?: string;
  status?: string;
  approvedAt?: string;
  receipt?: { url?: string } | null;
  totalAmount?: number;
  balanceAmount?: number; // 취소하고 남은 금액 (취소가 없으면 totalAmount와 같다)
};

export class TossPaymentsProvider implements PaymentProvider {
  readonly kind = 'toss' as const;
  private readonly logger = new Logger('TossPayments');
  private readonly auth: string;

  constructor(
    secretKey: string,
    readonly clientKey: string,
  ) {
    this.auth = `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`;
  }

  async issueBillingKey(authKey: string, customerKey: string): Promise<IssuedBillingKey> {
    const r = await this.call('POST', '/v1/billing/authorizations/issue', 'billing.issue', {
      authKey,
      customerKey,
    });
    if (!r.ok)
      throw new PaymentDeclinedError(
        r.err.code ?? 'UNKNOWN',
        r.err.message ?? '카드를 등록하지 못했어요.',
      );
    const b = r.body as {
      billingKey?: string;
      cardCompany?: string;
      cardNumber?: string;
      card?: { number?: string };
    };
    if (!b.billingKey) throw new PaymentUnavailableError('빌링키가 없는 응답');
    const number = b.cardNumber ?? b.card?.number ?? '';
    return {
      billingKey: b.billingKey,
      card: { company: b.cardCompany ?? null, last4: number ? number.slice(-4) : null },
    };
  }

  async charge(
    billingKey: string,
    req: ChargeRequest,
    idempotencyKey: string,
  ): Promise<ChargeResult> {
    const r = await this.call(
      'POST',
      `/v1/billing/${encodeURIComponent(billingKey)}`,
      'billing.charge',
      {
        customerKey: req.customerKey,
        amount: req.amount,
        orderId: req.orderId,
        orderName: req.orderName,
      },
      idempotencyKey,
    );
    // 나머지 4xx = 카드사·결제사의 거절 (돈이 나가지 않았다). 5xx·끊김·우리 쪽 키·요청 제한은 call이 PaymentUnavailableError로 던진다
    if (!r.ok)
      return {
        ok: false,
        code: r.err.code ?? 'UNKNOWN',
        message: r.err.message ?? '결제가 거절됐어요.',
      };
    const p = r.body as TossPayment;
    if (p.status !== 'DONE' || !p.paymentKey) {
      // 자동결제는 바로 승인(DONE)된다. 다른 상태면 결과를 확정하지 않고 조회로 다시 본다
      throw new PaymentUnavailableError(`예상하지 못한 결제 상태 ${p.status ?? '-'}`);
    }
    return {
      ok: true,
      paymentKey: p.paymentKey,
      approvedAt: p.approvedAt ? new Date(p.approvedAt) : new Date(),
      receiptUrl: p.receipt?.url ?? null,
    };
  }

  async cancel(
    paymentKey: string,
    reason: string,
    amount?: number,
    idempotencyKey?: string,
  ): Promise<void> {
    const r = await this.call(
      'POST',
      `/v1/payments/${encodeURIComponent(paymentKey)}/cancel`,
      'payment.cancel',
      amount === undefined
        ? { cancelReason: reason }
        : { cancelReason: reason, cancelAmount: amount },
      idempotencyKey,
    );
    if (!r.ok)
      throw new PaymentDeclinedError(
        r.err.code ?? 'UNKNOWN',
        r.err.message ?? '결제를 취소하지 못했어요.',
      );
  }

  async getPayment(orderId: string): Promise<PaymentLookup> {
    const r = await this.call(
      'GET',
      `/v1/payments/orders/${encodeURIComponent(orderId)}`,
      'payment.get',
    );
    if (!r.ok) {
      if (r.status === 404)
        return {
          status: 'NOT_FOUND',
          paymentKey: null,
          approvedAt: null,
          receiptUrl: null,
          canceledKrw: 0,
        };
      throw new PaymentUnavailableError(`결제 조회 실패 ${r.err.code ?? r.status}`);
    }
    const p = r.body as TossPayment;
    // 토스 결제 상태: READY · IN_PROGRESS · WAITING_FOR_DEPOSIT · DONE · CANCELED · PARTIAL_CANCELED · ABORTED · EXPIRED
    // PARTIAL_CANCELED는 승인된 결제에서 일부만 환불한 상태다. 돈은 받은 결제이므로 DONE으로 보고 돌려준 금액은 canceledKrw로 따로 준다:
    //   CANCELED로 보면 처리 대기(PENDING) 청구서가 "결제 취소"로 끝나, 실제로 낸 결제가 실패로 남는다 (billing.rules.ts fromLookup)
    const status: PaymentLookup['status'] =
      p.status === 'DONE' || p.status === 'PARTIAL_CANCELED'
        ? 'DONE'
        : p.status === 'CANCELED'
          ? 'CANCELED'
          : p.status === 'ABORTED' || p.status === 'EXPIRED'
            ? 'FAILED'
            : 'OTHER';
    return {
      status,
      paymentKey: p.paymentKey ?? null,
      approvedAt: p.approvedAt ? new Date(p.approvedAt) : null,
      receiptUrl: p.receipt?.url ?? null,
      canceledKrw: Math.max(0, (p.totalAmount ?? 0) - (p.balanceAmount ?? p.totalAmount ?? 0)),
    };
  }

  /**
   * 토스 API 한 번. 4xx는 { ok: false }로 돌려주고(거절·없음), 끊김·시간 초과·5xx는 결과를 모르므로 PaymentUnavailableError.
   * @param label 로그에 남길 이름 (경로에는 빌링키가 들어 있어 경로 대신 이것만 찍는다)
   */
  private async call(
    method: 'GET' | 'POST',
    path: string,
    label: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<{ ok: true; body: unknown } | { ok: false; status: number; err: TossError }> {
    const headers: Record<string, string> = { Authorization: this.auth };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error', // 다른 곳으로 시크릿 키가 담긴 요청이 가지 않게
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      this.logger.warn(`${label}: 연결 실패 (${(e as Error).name})`);
      throw new PaymentUnavailableError(`${label} 연결 실패`);
    }
    const json = (await res.json().catch(() => null)) as unknown;
    if (res.ok) return { ok: true, body: json ?? {} };
    const err = (json && typeof json === 'object' ? json : {}) as TossError;
    // 5xx·인증(401)·시간 초과(408)·요청 제한(429)·우리 키 문제(…KEY·AUTHORIZ… 코드)는 카드 거절이 아니라 '결과를 모름'으로 본다.
    // 거절로 보면 키 설정 실수나 키 교체 중에 돌아간 정기결제 점검이 모든 구독을 PAST_DUE로 바꾸고 '결제 실패' 메일을 보냈다.
    // 모름(PaymentUnavailableError)이면 청구서가 PENDING으로 남고 조회로 결과를 맞춘다 (billing.service.ts)
    // shortcut: 실제 토스 키로 오류 코드 전체를 돌려 보지 않았다, 운영 키를 받으면 코드표와 대조해 거절·모름을 다시 나눈다
    const ours =
      res.status === 401 ||
      res.status === 408 ||
      res.status === 429 ||
      /KEY|AUTHORIZ/.test(err.code ?? '');
    if (res.status >= 500 || ours) {
      this.logger.warn(`${label}: ${res.status} ${err.code ?? ''}`);
      throw new PaymentUnavailableError(`${label} ${res.status}`);
    }
    this.logger.log(`${label}: 거절 ${res.status} ${err.code ?? ''}`);
    return { ok: false, status: res.status, err };
  }
}
