// 가짜 결제사 (토스 키가 없는 개발·테스트, infra.module.ts). 돈이 나가지 않고, 같은 입력이면 늘 같은 결과다.
//
// [카드 흉내]  화면의 '테스트 결제'(FE2 Billing.tsx)나 테스트가 authKey에 넣는 말로 고른다
//   보통             : 결제가 늘 된다. 카드 '테스트카드 · 4242'
//   'decline' 포함   : 카드 등록은 되지만 결제가 늘 거절된다 (갱신 실패·다시 시도·만료 흉내). 카드 '테스트카드 · 0002'
//   'unknown' 포함   : 결제는 실제로 됐는데 응답이 끊긴 것처럼 PaymentUnavailableError (청구서 PENDING → 조회·웹훅으로 정리 흉내)
//   'bad' 포함       : 카드 등록부터 거절 (PaymentDeclinedError)
//   빌링키에 그 표시를 넣어 두어, 서버를 다시 켜도 같은 카드는 같은 결과다.
// [결제 기록]  주문 번호 → 결제를 이 프로세스 메모리에 둔다 (getPayment·같은 Idempotency-Key 다시 보내기 흉내).
//   shortcut: 서버를 다시 켜면 기록이 사라져 그 전 주문은 NOT_FOUND로 보인다, 데모·테스트에는 충분하다
import { createHash } from 'node:crypto';
import {
  ChargeRequest,
  ChargeResult,
  IssuedBillingKey,
  PaymentDeclinedError,
  PaymentLookup,
  PaymentProvider,
  PaymentUnavailableError,
} from './payment-provider';

type Kind = 'ok' | 'decline' | 'unknown';

export class MockPaymentProvider implements PaymentProvider {
  readonly kind = 'mock' as const;
  readonly clientKey = null;
  private readonly payments = new Map<
    string,
    { paymentKey: string; approvedAt: Date; amount: number; canceledKrw: number }
  >();
  private readonly byKey = new Map<string, ChargeResult>();

  issueBillingKey(authKey: string, customerKey: string): Promise<IssuedBillingKey> {
    if (authKey.includes('bad')) {
      return Promise.reject(
        new PaymentDeclinedError('INVALID_CARD', '[테스트] 카드를 등록하지 못했어요.'),
      );
    }
    const kind: Kind = authKey.includes('decline')
      ? 'decline'
      : authKey.includes('unknown')
        ? 'unknown'
        : 'ok';
    const hash = createHash('sha256')
      .update(`${authKey}:${customerKey}`)
      .digest('hex')
      .slice(0, 24);
    return Promise.resolve({
      billingKey: `mock_${kind}_${hash}`,
      card: { company: '테스트카드', last4: kind === 'decline' ? '0002' : '4242' },
    });
  }

  charge(billingKey: string, req: ChargeRequest, idempotencyKey: string): Promise<ChargeResult> {
    // 같은 Idempotency-Key는 처음 결과 그대로 (토스와 같은 약속)
    const seen = this.byKey.get(idempotencyKey);
    if (seen) return Promise.resolve(seen);
    const kind = billingKey.split('_')[1] as Kind;
    if (kind === 'decline') {
      const out: ChargeResult = {
        ok: false,
        code: 'REJECT_CARD_PAYMENT',
        message: '[테스트] 카드사에서 결제를 거절했어요.',
      };
      this.byKey.set(idempotencyKey, out);
      return Promise.resolve(out);
    }
    const done = {
      paymentKey: `mock_pay_${req.orderId}`,
      approvedAt: new Date(),
      amount: req.amount,
      canceledKrw: 0,
    };
    this.payments.set(req.orderId, done);
    if (kind === 'unknown')
      return Promise.reject(new PaymentUnavailableError('[테스트] 응답이 끊겼어요'));
    const out: ChargeResult = {
      ok: true,
      paymentKey: done.paymentKey,
      approvedAt: done.approvedAt,
      receiptUrl: null,
    };
    this.byKey.set(idempotencyKey, out);
    return Promise.resolve(out);
  }

  /** amount를 주면 그만큼만 (토스처럼 남은 금액을 넘으면 남은 만큼), 비우면 남은 금액 전부 */
  cancel(paymentKey: string, _reason?: string, amount?: number): Promise<void> {
    for (const p of this.payments.values()) {
      if (p.paymentKey !== paymentKey) continue;
      p.canceledKrw = Math.min(p.amount, p.canceledKrw + (amount ?? p.amount));
    }
    return Promise.resolve();
  }

  getPayment(orderId: string): Promise<PaymentLookup> {
    const p = this.payments.get(orderId);
    if (!p)
      return Promise.resolve({
        status: 'NOT_FOUND',
        paymentKey: null,
        approvedAt: null,
        receiptUrl: null,
        canceledKrw: 0,
      });
    return Promise.resolve({
      status: p.canceledKrw >= p.amount ? 'CANCELED' : 'DONE',
      paymentKey: p.paymentKey,
      approvedAt: p.approvedAt,
      receiptUrl: null,
      canceledKrw: p.canceledKrw,
    });
  }
}
