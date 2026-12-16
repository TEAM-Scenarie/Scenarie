// 토스 응답 분류: 카드 거절(4xx)과 '결과를 모름'(5xx·우리 키 문제·요청 제한)을 나눈다 (toss-payments.provider.ts call)
import { PaymentUnavailableError } from './payment-provider';
import { TossPaymentsProvider } from './toss-payments.provider';

describe('TossPaymentsProvider.charge 응답 분류', () => {
  const toss = new TossPaymentsProvider('test_sk', 'test_ck');
  const reply = (status: number, body: object) =>
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
  const charge = () =>
    toss.charge('bk', { customerKey: 'c', amount: 1000, orderId: 'o', orderName: 'PRO' }, 'idem');

  afterEach(() => jest.restoreAllMocks());

  it('카드사 거절(400 등)은 거절 결과로 돌려준다', async () => {
    reply(400, { code: 'REJECT_CARD_COMPANY', message: '거절' });
    await expect(charge()).resolves.toMatchObject({ ok: false, code: 'REJECT_CARD_COMPANY' });
  });

  it.each([
    [401, 'UNAUTHORIZED_KEY'],
    [429, 'TOO_MANY_REQUESTS'],
    [403, 'INVALID_API_KEY'],
    [500, 'FAILED_INTERNAL_SYSTEM_PROCESSING'],
  ])('%i %s는 거절이 아니라 결과를 모름(PaymentUnavailableError)', async (status, code) => {
    reply(status, { code });
    await expect(charge()).rejects.toBeInstanceOf(PaymentUnavailableError);
  });
});
