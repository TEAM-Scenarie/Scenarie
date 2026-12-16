import { useRefreshOnFocus } from '../../core/useRefreshOnFocus';
import { isDesktop, openExternal, reportPlatformError } from '../../core/platform';
import { externalLinkClick } from '../../core/platform';
import { replaceCurrentURL } from '../../core/router';
// 내 설정 > 요금제와 결제: 내 계정의 판, 판 카드(무료 · PRO · 기업용), PRO 구독(카드·다음 결제·해지), 결제 내역.
// BE GET /me/billing (API 문서 '자동결제 구독'). 요금제는 계정 단위라 내가 대표인 작업실 전부에 적용된다.
//
// [카드 등록]  결제사가 토스면 토스 SDK의 카드 등록 창(requestBillingAuth)을 연다. 창은 페이지를 토스로 옮겼다가
//   successUrl(이 탭, ?settings=billing&billing=subscribe|card)로 돌려보내며 authKey·customerKey를 붙인다 → 이 화면이 열리면서 그 값을 서버에 보낸다.
//   카드 등록만은 결제사 화면을 거쳐야 해서 '제자리 창' 규칙의 예외다. 그 밖의 일(시작 확인·해지·카드 바꾸기 확인·기업용 문의)은 모두 이 자리의 떠 있는 창이다.
//   가짜 결제(mock, 키 없는 개발·데모)면 SDK 없이 '테스트 결제' 확인 창 하나로 끝난다.
// [약속하지 않는 것]  판마다 무엇이 열리는지(기능)는 아직 정해지지 않았다. 카드에는 이름·가격·한 줄 설명만 둔다.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, api } from '../../core/api';
import { day, fullDay, lastDay, won } from '../../core/labels';
import { setQuery, useLocation } from '../../core/router';
import { SITE } from '../../core/site';
import { ConfirmButton, Dialog, ErrorLine, I, Icon, IconButton, Loaded, useAction, useLoad, PageHead } from '../../core/ui';
import { PlanPill, licenseChanged } from './LicenseBadge';
import { webOrigin } from '../../core/platform';

type SubStatus = 'ACTIVE' | 'PAST_DUE' | 'CANCELED' | 'EXPIRED';
type InvStatus = 'PENDING' | 'PAID' | 'FAILED' | 'CANCELED' | 'REFUNDED';
// 카드로 구독할 수 있는 판 (BE plan.rules.ts SELF_SERVE_EDITIONS). MAX는 PRO의 윗판
type Paid = 'PRO' | 'MAX';
type Sub = {
  id: string;
  edition: Paid; // 다음 결제부터의 판 (판을 바꾸면 바로 바뀐다. 이번 기간 라이선스는 낸 판 그대로)
  status: SubStatus;
  priceKrw: number;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  nextRetryAt: string | null;
  retryCount: number;
  card: { company: string | null; last4: string | null };
};
type Inv = {
  id: string;
  periodStart: string;
  periodEnd: string;
  amountKrw: number;
  refundedKrw: number;
  status: InvStatus;
  paidAt: string | null;
  failureReason: string | null;
  receiptUrl: string | null;
  /** 판 올리기 차액 결제면 올린 판과 차액을 낸 날 수 (BE invoices.upgrade_to). 보통 결제면 null */
  upgrade: { to: string; days: number } | null;
};
type Block = 'UNAVAILABLE' | 'NOT_FOR_SALE' | 'HIGHER_EDITION' | 'SUBSCRIBED';
export type BillingView = {
  provider: 'toss' | 'mock' | null;
  clientKey: string | null;
  customerKey: string;
  proPriceKrw: number | null;
  maxPriceKrw: number | null;
  weeklyCreditKrw: Record<'FREE' | Paid | 'ENTERPRISE', number>; // 판마다 기본 제공 크레딧(원/주, 0 = 없음)
  // 판마다 만들기 한도 (null = 제한 없음, 관리자 '요금제'에서 정함 — 숫자를 화면에 박아 두지 않는다)
  createLimits: Record<'FREE' | Paid | 'ENTERPRISE', { maxWorkspaces: number | null; maxProjectsPerWorkspace: number | null }>;
  blocked: Block | null;
  /** 제품 키·운영자로 지금 쓰는 판 (구독이 준 것 제외). 이보다 낮은 판은 구독 단추를 잠근다 (BE heldEdition) */
  heldEdition: Paid | 'ENTERPRISE' | null;
  /** 구독 중 PRO → MAX를 지금 올리면 받을 차액 (BE billing.rules.ts upgradeCharge). 확인 창이 이 금액을 말한다 */
  upgradeQuote: { edition: Paid; amountKrw: number; days: number; monthlyKrw: number } | null;
  subscription: Sub | null;
  invoices: Inv[];
};

/** 카드 모양 (icons.ts에 없어 여기 그린다) */
const CARD = 'M2 6h20v12H2zM2 10h20M6 15h4';
const TONE = { ok: 'olive', warn: 'honey', bad: 'clay', off: 'stone' } as const;
export const SUB_STATUS: Record<SubStatus, { label: string; tone: keyof typeof TONE }> = {
  ACTIVE: { label: '사용 중', tone: 'ok' },
  PAST_DUE: { label: '결제 연체', tone: 'warn' },
  CANCELED: { label: '해지됨', tone: 'off' },
  EXPIRED: { label: '끝남', tone: 'off' },
};
const INV_STATUS: Record<InvStatus, { label: string; tone: keyof typeof TONE }> = {
  PENDING: { label: '확인 중', tone: 'warn' },
  PAID: { label: '결제됨', tone: 'ok' },
  FAILED: { label: '실패', tone: 'bad' },
  CANCELED: { label: '결제 안 됨', tone: 'off' },
  REFUNDED: { label: '환불', tone: 'off' },
};
export const Tone = ({ tone, children }: { tone: keyof typeof TONE; children: string }) => (
  <span className={`chip chip--small bill-chip bill-chip--${TONE[tone]}`}>{children}</span>
);
const priceText = (n: number) => `${won(n)} / 월`;
// 요금제 카드 아이콘: 왼쪽 아래 요금제 배지와 같은 모양 (FREE 동그라미 · PRO 별 · MAX 반짝임 · ENTERPRISE 왕관)
const FREE_ICON = 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z';
/** 판의 기본 제공 크레딧 한 줄 (0이면 없음 → 빈 글) */
const weeklyText = (n: number) => (n > 0 ? `매주 크레딧 ${won(n)} (수요일 12시 초기화)` : '');
/** 판의 만들기 한도 한 줄. 둘 다 제한 없음이면 '작업실·프로젝트 제한 없음' */
const limitText = (l: { maxWorkspaces: number | null; maxProjectsPerWorkspace: number | null; maxFilesPerProject?: number | null }) =>
  l.maxWorkspaces === null && l.maxProjectsPerWorkspace === null && l.maxFilesPerProject == null
    ? '작업실·프로젝트·자료 제한 없음'
    : `작업실 ${l.maxWorkspaces === null ? '제한 없음' : `${l.maxWorkspaces}개`}, 작업실마다 프로젝트 ${l.maxProjectsPerWorkspace === null ? '제한 없음' : `${l.maxProjectsPerWorkspace}개`}, 프로젝트마다 자료 ${l.maxFilesPerProject == null ? '제한 없음' : `${l.maxFilesPerProject}개`}`;
/** 클릭마다 새 Idempotency-Key (Drafts.tsx와 같은 모양) */
const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

/** 토스 SDK(v2 standard)를 한 번만 불러온다. 결제사 키가 있을 때만 부른다 (가짜 결제·데모는 SDK를 받지 않는다) */
type TossSdk = (clientKey: string) => { payment: (o: { customerKey: string }) => { requestBillingAuth: (o: { method: 'CARD'; successUrl: string; failUrl: string }) => Promise<void> } };
let sdk: Promise<TossSdk> | null = null;
function loadToss(): Promise<TossSdk> {
  sdk ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://js.tosspayments.com/v2/standard';
    s.onload = () => ((window as unknown as { TossPayments?: TossSdk }).TossPayments ? resolve((window as unknown as { TossPayments: TossSdk }).TossPayments) : reject(new Error('sdk')));
    s.onerror = () => {
      sdk = null; // 다음에 다시 시도할 수 있게
      reject(new Error('sdk'));
    };
    document.head.append(s);
  });
  return sdk;
}
/** 판의 월 가격 (null = 준비 중) */
const priceOf = (b: BillingView, e: Paid) => (e === 'MAX' ? b.maxPriceKrw : b.proPriceKrw);
/** 카드 등록 창이 돌아올 주소: 지금 화면 + 이 탭 + 무엇을 하던 중이었는지 (+ 구독할 판: 토스 창을 다녀오면 화면 상태가 사라진다) */
// 카드 등록을 이 탭에서 시작했다는 표 (#13-3). 돌아온 주소의 bn과 같을 때만 서버에 보낸다:
// 주소만 믿으면 남이 만든 링크(?billing=subscribe&authKey=…)를 누르기만 해도 구독 요청이 나갔다. 탭마다 따로라 sessionStorage
const NONCE_KEY = 'scenarie.billing.nonce';
const readNonce = () => {
  try {
    return sessionStorage.getItem(NONCE_KEY);
  } catch {
    return null;
  }
};
const writeNonce = (v: string | null) => {
  try {
    if (v) sessionStorage.setItem(NONCE_KEY, v);
    else sessionStorage.removeItem(NONCE_KEY);
  } catch {
    /* 저장이 막힌 브라우저: 돌아와도 확인이 안 맞아 다시 시도하라고 안내된다 */
  }
};

const backUrl = (mode: 'subscribe' | 'card' | 'fail', nonce: string, edition?: Paid) => {
  const q = new URLSearchParams(location.search);
  q.set('settings', 'billing');
  q.set('billing', mode);
  q.set('bn', nonce);
  if (edition) q.set('plan', edition);
  // 결제사가 되돌려 보낼 웹 주소 (데스크톱 앱의 location.origin은 결제사가 열 수 없다: core/platform.ts webOrigin)
  return `${webOrigin()}${location.pathname}?${q}`;
};

/** 설정창의 내 계정 항목 '요금제와 결제' (요금제는 계정 단위, 결제·해지는 계정 주인 본인) */
export default function Billing() {
  const state = useLoad(() => api.get<BillingView>('/me/billing'), []);
  // 결제·해지 응답으로 바꾼 화면 (다시 읽지 않고 응답을 그대로 쓴다)
  const [view, setView] = useState<BillingView | null>(null);
  // 새 조회가 끝나면 로컬 작업 응답을 내려놓는다. 서버 값이 최초 값으로 되돌아온 경우에도 갱신한다.
  const [reading, setReading] = useState(state.loading);
  if (reading !== state.loading) {
    setReading(state.loading);
    if (!state.loading && !state.error) setView(null);
  }
  const b = view ?? state.data ?? null;
  const [dialog, setDialog] = useState<null | 'start' | 'card' | 'enterprise'>(null);
  // 결제 창 SDK는 창을 열 때 미리 받아 둔다: '카드 등록하고 결제'를 누른 뒤에 받으면 그만큼 결제 창이 늦게 떴다 (#13 성능).
  // 실패해도 여기서는 조용히 둔다 — 누를 때 다시 받고, 그때 실패하면 안내한다 (registerCard)
  useEffect(() => {
    if ((dialog === 'start' || dialog === 'card') && b?.provider === 'toss') void loadToss().catch(() => undefined);
  }, [dialog, b?.provider]);
  const [pick, setPick] = useState<Paid>('PRO'); // 시작하기 창에서 구독할 판
  const back = useCardReturn(setView);
  const act = useAction();
  useRefreshOnFocus(() => { if (!dialog && !act.busy) state.reload(); });
  const browserBilling = isDesktop() && b?.provider === 'toss';
  const openBrowserBilling = () => {
    try { void openExternal(`${webOrigin()}/?settings=billing`).catch(reportPlatformError); }
    catch (e) { reportPlatformError(e); }
  };

  /** 카드 등록: 토스면 SDK 창(페이지가 토스로 갔다가 돌아온다), 가짜 결제면 바로 서버로 */
  const registerCard = (mode: 'subscribe' | 'card', authKey?: string) =>
    act.run(async () => {
      if (!b?.customerKey) return;
      if (browserBilling) { openBrowserBilling(); return; }
      if (b.provider === 'toss' && b.clientKey) {
        const toss = await loadToss().catch(() => {
          // errorText는 ApiError가 아니면 '서버에 연결하지 못했어요'로 바꾸므로 ApiError로 던져 이 문구를 그대로 보인다
          throw new ApiError(0, 'SDK_LOAD', '결제 창을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.');
        });
        const nonce = newKey();
        writeNonce(nonce);
        await toss(b.clientKey)
          .payment({ customerKey: b.customerKey })
          .requestBillingAuth({ method: 'CARD', successUrl: backUrl(mode, nonce, mode === 'subscribe' ? pick : undefined), failUrl: backUrl('fail', nonce) })
          .catch((e: { code?: string; message?: string }) => {
            if (e?.code === 'USER_CANCEL') return; // 사용자가 창을 닫은 것: 오류 문구를 띄우지 않는다
            throw new ApiError(0, e?.code ?? 'TOSS_ERROR', e?.message || '카드 등록을 완료하지 못했어요. 잠시 후 다시 시도해 주세요.');
          });
        return; // 여기서 페이지가 토스로 넘어간다
      }
      const body = { authKey: authKey ?? `mock-${newKey()}`, customerKey: b.customerKey, ...(mode === 'subscribe' ? { edition: pick } : {}) };
      const next = await api.post<BillingView>(`/me/billing/${mode}`, body, { 'Idempotency-Key': newKey() });
      setView(next);
      licenseChanged(); // 구독을 시작하면 판이 바로 바뀐다: 왼쪽 아래 배지도 같이
      setDialog(null);
    });

  const post = (path: 'cancel' | 'resume') =>
    api.post<BillingView>(`/me/billing/${path}`).then((v) => {
      setView(v);
      licenseChanged();
    });
  /** 구독 중인 판 바꾸기 (BE billing.service.ts changePlan). 올리기는 바로(남은 기간 차액 결제), 내리기는 다음 결제일부터 */
  const changePlan = (edition: Paid) => api.post<BillingView>('/me/billing/plan', { edition }).then(setView);
  const start = (e: Paid) => browserBilling ? openBrowserBilling() : (setPick(e), setDialog('start'));

  return (
    <div className="container stack-xl">
      <PageHead
        eyebrow="Billing"
        title="요금제와 결제"
        badge={<PlanPill key={b?.subscription?.currentPeriodEnd ?? 'none'} />}
        lead="내 계정의 요금제와 결제 내역을 확인해요. 내가 대표인 모든 작업실에 같은 요금제가 적용돼요."
      />
      {browserBilling && <p className="notice">카드 등록은 브라우저에서 진행해요. 완료한 뒤 앱으로 돌아오면 결제 정보를 다시 불러와요.</p>}
      {back.error && <ErrorLine text={back.error} />}
      {back.busy && <p className="muted" role="status">카드를 확인하고 결제하는 중이에요…</p>}

      <Loaded state={state} rows={3}>
        {() =>
          b && (
            <>
              {b.subscription && (
                <Subscription
                  sub={b.subscription}
                  canAct
                  onCard={() => browserBilling ? openBrowserBilling() : setDialog('card')}
                  onCancel={() => post('cancel')}
                  onResume={() => post('resume')}
                />
              )}

              <section className="stack" aria-labelledby="bill-plans">
                <h3 id="bill-plans" data-en="Plans">
                  요금제
                </h3>
                <ul className="plain bill-plans" role="list">
                  <PlanCard
                    icon={FREE_ICON}
                    name="FREE"
                    price="0원"
                    line={[weeklyText(b.weeklyCreditKrw.FREE), limitText(b.createLimits.FREE)].filter(Boolean).join(' · ')}
                  />
                  {(['PRO', 'MAX'] as const).map((e) => (
                    <PlanCard
                      key={e}
                      icon={e === 'MAX' ? I.sparkles : I.star}
                      name={e}
                      price={priceOf(b, e) === null ? '준비 중' : priceText(priceOf(b, e)!)}
                      line={[weeklyText(b.weeklyCreditKrw[e]), limitText(b.createLimits[e]), e === 'MAX' ? 'PRO의 윗 요금제예요. 카드로 매달 자동 결제해요.' : '카드로 매달 자동 결제해요. 언제든 해지할 수 있어요.'].filter(Boolean).join(' · ')}
                      current={b.blocked === 'SUBSCRIBED' && b.subscription?.edition === e}
                    >
                      <PaidAction b={b} edition={e} onStart={() => start(e)} onChange={() => changePlan(e)} />
                    </PlanCard>
                  ))}
                  <PlanCard icon={I.crown} name="ENTERPRISE" price="문의" line={[weeklyText(b.weeklyCreditKrw.ENTERPRISE), limitText(b.createLimits.ENTERPRISE), '팀 규모와 계약 조건에 맞춰 정해요.'].filter(Boolean).join(' · ')} current={b.heldEdition === 'ENTERPRISE'}>
                    <button type="button" className="btn btn--quiet btn--small" onClick={() => setDialog('enterprise')}>
                      <Icon d={I.mail} />
                      문의하기
                    </button>
                  </PlanCard>
                </ul>
              </section>

              <Invoices list={b.invoices} />

              {/* key: 창을 열 때마다 새로 그려 지난번 동의 체크가 남지 않게 (#13-4) */}
              <StartDialog key={dialog === 'start' ? 'start-open' : 'start-closed'} open={dialog === 'start'} b={b} edition={pick} busy={act.busy} error={act.error} onClose={() => (setDialog(null), act.setError(''))} onGo={(authKey) => void registerCard('subscribe', authKey)} />
              <CardDialog open={dialog === 'card'} b={b} busy={act.busy} error={act.error} onClose={() => (setDialog(null), act.setError(''))} onGo={() => void registerCard('card')} />
              <Dialog open={dialog === 'enterprise'} title="ENTERPRISE 문의" onClose={() => setDialog(null)}>
                <p>ENTERPRISE는 팀 규모와 계약 조건에 맞춰 영업 담당과 정해요. 아래로 연락해 주세요.</p>
                <p className="bill-contact">
                  {SITE.TEMP && <span className="chip chip--small">임시</span>}
                  <span>{SITE.email}</span>
                  <span>{SITE.phone}</span>
                </p>
              </Dialog>
            </>
          )
        }
      </Loaded>
    </div>
  );
}

/**
 * 토스 카드 등록 창에서 돌아왔을 때: 주소의 authKey·customerKey를 서버에 보내고(구독 시작 또는 카드 바꾸기) 주소에서 지운다.
 * 실패해 돌아왔으면(failUrl) 결제사가 붙인 message를 보인다. 같은 값으로 두 번 보내지 않게 한 번만 돈다
 */
function useCardReturn(onView: (v: BillingView) => void) {
  const { query } = useLocation();
  const act = useAction();
  const done = useRef(false);
  const mode = query.get('billing');
  const authKey = query.get('authKey');
  const customerKey = query.get('customerKey');
  const nonce = query.get('bn');
  const plan = query.get('plan') === 'MAX' ? 'MAX' : 'PRO'; // 구독할 판 (backUrl이 붙였다)
  useEffect(() => {
    if (!mode || done.current) return;
    done.current = true;
    // 주소를 먼저 정리한다: 새로 고쳐도 같은 authKey로 다시 보내지 않게
    const q = new URLSearchParams(location.search);
    for (const k of ['billing', 'authKey', 'customerKey', 'code', 'message', 'orderId', 'plan', 'bn']) q.delete(k);
    replaceCurrentURL(`${location.pathname}?${q}`);
    const mine = !!nonce && nonce === readNonce();
    writeNonce(null); // 한 번 쓰면 버린다
    if (!mine) {
      // 이 탭에서 시작하지 않은 복귀(남이 보낸 링크·다른 탭): 아무것도 보내지 않는다
      act.setError('카드 등록을 확인하지 못했어요. 이 화면에서 다시 시작해 주세요.');
      return;
    }
    if (mode === 'fail') {
      // 주소의 message는 누구나 바꿔 넣을 수 있어 그대로 보이지 않는다 (가짜 '고객센터 번호' 같은 문구가 공식 오류처럼 보였다)
      act.setError('카드를 등록하지 못했어요. 카드 정보를 확인하고 다시 시도해 주세요.');
      return;
    }
    if (!authKey || !customerKey || (mode !== 'subscribe' && mode !== 'card')) return;
    void act.run(() =>
      api.post<BillingView>(`/me/billing/${mode}`, { authKey, customerKey, ...(mode === 'subscribe' ? { edition: plan } : {}) }, { 'Idempotency-Key': newKey() }).then((v) => {
        onView(v);
        licenseChanged();
      }),
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 결제사에서 돌아온 값으로 한 번만 보낸다 (done이 두 번째를 막는다)
  }, [mode]);
  return act;
}

function PlanCard({ icon, name, price, line, current, children }: { icon: string; name: string; price: string; line: string; current?: boolean; children?: ReactNode }) {
  return (
    <li className="bill-plan" data-current={current ? '' : undefined}>
      <span className="bill-plan__icon" aria-hidden="true">
        <Icon d={icon} />
      </span>
      <div className="bill-plan__body">
        <b>
          {name} {current && <Tone tone="ok">현재 요금제</Tone>}
        </b>
        <span className="bill-plan__price">
          {price}
        </span>
        <small className="muted">{line}</small>
      </div>
      {children && <div className="bill-plan__act">{children}</div>}
    </li>
  );
}

/**
 * PRO·MAX 카드의 단추 자리: 시작할 수 있으면 '시작하기', 다른 판을 구독 중이면 '올리기'·'바꾸기', 아니면 왜 안 되는지 한 줄.
 * - 올리기(PRO → MAX): 바로 MAX가 되고, 이번 기간에 남은 날만큼 할인된 차액을 지금 결제한다 (확인 창이 금액·남은 날을 말한다)
 * - 내리기(MAX → PRO): 다음 결제일부터 (이번 기간은 낸 판 그대로)
 */
const RANK = ['PRO', 'MAX', 'ENTERPRISE'] as const;

function PaidAction({ b, edition, onStart, onChange }: { b: BillingView; edition: Paid; onStart: () => void; onChange: () => Promise<unknown> }) {
  const price = priceOf(b, edition);
  const sub = b.subscription;
  const live = sub && (sub.status === 'ACTIVE' || sub.status === 'PAST_DUE');
  if (b.blocked === 'SUBSCRIBED') {
    if (!live || sub.edition === edition) return null; // 카드에 '현재 요금제'가 붙고 위 구독 상자가 있다
    if (price === null) return <small className="muted">준비 중이에요</small>;
    const q = b.upgradeQuote;
    if (q && q.edition === edition && sub.status === 'ACTIVE') {
      return (
        <ConfirmButton
          label={`${edition}로 올리기`}
          className="btn btn--small"
          question={
            q.amountKrw > 0
              ? `남은 ${q.days}일만큼 할인돼서 지금 ${won(q.amountKrw)}을 결제해요. 다음 결제일부터 ${edition} 월 ${won(q.monthlyKrw)}. 지금 바로 ${edition}로 바뀌어요.`
              : `이번 결제 기간이 거의 끝나 추가 결제 없이 지금 바로 ${edition}로 바뀌어요. 다음 결제일부터 ${edition} 월 ${won(q.monthlyKrw)}.`
          }
          confirmLabel={q.amountKrw > 0 ? `${won(q.amountKrw)} 결제하고 올리기` : '올리기'}
          onConfirm={onChange}
        />
      );
    }
    return (
      <ConfirmButton
        label={`${edition}로 바꾸기`}
        className="btn btn--quiet btn--small"
        question={`다음 결제일${sub.currentPeriodEnd ? `(${fullDay(sub.currentPeriodEnd)})` : ''}부터 ${edition}로 바꾸고 ${priceText(price)}으로 결제해요. 이번 결제 기간은 지금 요금제 그대로예요. 바꿀까요?`}
        confirmLabel="바꾸기"
        onConfirm={onChange}
      />
    );
  }
  // 키·운영자로 더 높은 판을 쓰는 중이면 낮은 판은 시작할 수 없다: 결제되면 그 판이 높은 판을 끝내 버린다 (BE도 409로 막는다)
  const held = b.heldEdition;
  if (held && RANK.indexOf(held) > RANK.indexOf(edition)) return <small className="muted">{held} 이용 중</small>;
  if (b.blocked === null && price !== null) {
    return (
      <button type="button" className="btn btn--small" onClick={onStart}>
        <Icon d={edition === 'MAX' ? I.sparkles : I.star} />
        {edition} 시작하기
      </button>
    );
  }
  const say: Record<Block, string> = {
    SUBSCRIBED: '구독 중',
    NOT_FOR_SALE: '준비 중이에요',
    HIGHER_EDITION: `${b.heldEdition ?? 'ENTERPRISE'} 이용 중`,
    UNAVAILABLE: '결제 준비 중이에요',
  };
  return <small className="muted">{price === null ? '준비 중이에요' : say[b.blocked!]}</small>;
}

/** 지금 구독: 상태, 다음 결제(날짜·금액), 카드, 해지·해지 취소. 끝난 구독은 한 줄로만 */
function Subscription({ sub, canAct, onCard, onCancel, onResume }: { sub: Sub; canAct: boolean; onCard: () => void; onCancel: () => Promise<unknown>; onResume: () => Promise<unknown> }) {
  const resume = useAction();
  const live = sub.status === 'ACTIVE' || sub.status === 'PAST_DUE';
  // 해지 예약이 끝나 CANCELED가 돼도 BE는 cancelAtPeriodEnd를 그대로 둔다 (늦은 결제 복구가 이 값을 읽음).
  // 그래서 '해지 예약'은 아직 살아 있는 구독일 때만 말한다. 아니면 '해지됨'과 엇갈린 안내가 함께 뜬다
  const scheduled = live && sub.cancelAtPeriodEnd;
  const end = sub.currentPeriodEnd;
  const s = SUB_STATUS[sub.status];
  return (
    <section className="wing__box stack-sm bill-sub" aria-labelledby="bill-sub">
      <div className="bill-sub__head">
        <h3 id="bill-sub" data-en="Subscription">
          {sub.edition} 구독
        </h3>
        {scheduled ? <Tone tone="warn">해지 예약</Tone> : <Tone tone={s.tone}>{s.label}</Tone>}
      </div>
      {live && (
        <dl className="bill-facts">
          <div>
            <dt>
              <Icon d={I.calendar} />
              {sub.cancelAtPeriodEnd ? '끝나는 날' : '다음 결제'}
            </dt>
            <dd>
              {end ? fullDay(end) : '-'}
              {!sub.cancelAtPeriodEnd && <span className="muted"> · {won(sub.priceKrw)}</span>}
            </dd>
          </div>
          <div>
            <dt>
              <Icon d={CARD} />
              카드
            </dt>
            <dd>
              {sub.card.company ?? '카드'} ····{sub.card.last4 ?? ''}
              {canAct && <IconButton icon={I.swap} label="카드 바꾸기" onClick={onCard} />}
            </dd>
          </div>
        </dl>
      )}
      {sub.status === 'PAST_DUE' && (
        <p className="notice notice--error" role="note">
          <span>
            지난 결제가 되지 않았어요. {sub.nextRetryAt ? `${day(sub.nextRetryAt)}에 다시 결제해요. ` : ''}카드를 바꾸면 바로 다시 결제해요. 결제가 될 때까지 {sub.edition}는 낸 기간까지만 써요.
          </span>
        </p>
      )}
      {scheduled && <p className="muted">종료일까지 {sub.edition}를 이용할 수 있어요. 종료 전에는 해지를 취소할 수 있어요.</p>}
      {!live && <p className="muted">{sub.status === 'EXPIRED' ? '결제에 계속 실패해 구독이 종료됐어요.' : '구독을 해지했어요.'} 다시 시작하려면 아래 요금제 카드에서 시작해요.</p>}
      {canAct && live && (
        <div className="actions actions--start">
          {sub.cancelAtPeriodEnd ? (
            <button type="button" className="btn btn--small" disabled={resume.busy} aria-busy={resume.busy} onClick={() => void resume.run(onResume)}>
              <Icon d={I.undo} />
              해지 취소
            </button>
          ) : (
            <ConfirmButton
              label="구독 해지"
              className="btn btn--quiet btn--small"
              question={
                sub.status === 'PAST_DUE'
                  ? '결제가 밀린 구독을 지금 종료할까요? 이후 결제는 다시 시도하지 않아요.'
                  : `${end ? fullDay(end) : '이번 기간 끝'}까지 ${sub.edition}를 쓰고 끝나요. 남은 기간은 환불되지 않아요. 해지할까요?`
              }
              confirmLabel="해지"
              onConfirm={onCancel}
            />
          )}
        </div>
      )}
      {resume.error && <ErrorLine text={resume.error} />}
    </section>
  );
}

function Invoices({ list }: { list: Inv[] }) {
  return (
    <section className="stack-sm" aria-labelledby="bill-invoices">
      <h3 id="bill-invoices" data-en="Invoices">
        결제 내역
      </h3>
      {list.length === 0 ? (
        <p className="muted">아직 결제 내역이 없어요. PRO·MAX 구독을 시작하면 매월 결제 내역을 확인할 수 있어요.</p>
      ) : (
        <table className="table bill-invoices">
          <thead>
            <tr>
              <th scope="col">기간</th>
              <th scope="col" className="num">
                금액
              </th>
              <th scope="col">상태</th>
              <th scope="col">
                <span className="visually-hidden">영수증</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.map((i) => (
              <tr key={i.id}>
                <td>
                  {/* 기간 끝(이 시각부터 효과 없음)을 사람이 읽는 마지막 날로 */}
                  {day(i.periodStart)} ~ {lastDay(i.periodEnd)}
                  {i.failureReason && <small className="muted bill-why">{i.failureReason}</small>}
                </td>
                <td className="num">
                  {won(i.amountKrw)}
                  {i.upgrade && <small className="muted bill-why">{`${i.upgrade.to === 'MAX' ? 'PRO→' : '→'}${i.upgrade.to} 업그레이드 (${i.upgrade.days}일 차액)`}</small>}
                  {i.status === 'PAID' && i.refundedKrw > 0 && <small className="muted bill-why">{won(i.refundedKrw)} 환불됨</small>}
                </td>
                <td>
                  <Tone tone={INV_STATUS[i.status].tone}>{INV_STATUS[i.status].label}</Tone>
                </td>
                <td>
                  {/* 결제사가 준 주소지만 href에 그대로 넣으므로 https만 링크로 둔다 (javascript: 같은 주소가 섞여도 눌러 실행되지 않게) */}
                  {i.receiptUrl?.startsWith('https://') && (
                    <a onClick={externalLinkClick} className="icon-btn" href={i.receiptUrl} target="_blank" rel="noreferrer" aria-label="영수증 보기" data-tip="영수증">
                      <Icon d={I.external} />
                    </a>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/**
 * PRO·MAX 시작 확인: 가격·자동 결제·해지 규칙을 보이고 정기결제 동의를 받는다. 토스면 동의 뒤 카드 등록 창, 가짜 결제면 바로 테스트 결제.
 * 가짜 결제는 거절 카드도 고를 수 있다 (화면에서 실패 흐름을 볼 수 있게, BE mock-payment.provider.ts의 'decline')
 */
function StartDialog({ open, b, edition, busy, error, onClose, onGo }: { open: boolean; b: BillingView; edition: Paid; busy: boolean; error: string; onClose: () => void; onGo: (authKey?: string) => void }) {
  const [agree, setAgree] = useState(false);
  const mock = b.provider === 'mock';
  const price = priceOf(b, edition) ?? 0;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 창을 열 때마다 새 거절 카드 키를 만든다
  const declineKey = useMemo(() => `mock-decline-${newKey()}`, [open]);
  return (
    <Dialog open={open} title={mock ? `테스트 결제 · ${edition}` : `${edition} 시작하기`} onClose={onClose}>
      <div className="stack-sm">
        {mock && (
          <p className="notice" role="note">
            <span>
              <b>[테스트]</b> 테스트 결제로, 실제 요금은 청구되지 않아요. 실제 결제는 결제사 계약 후 이용할 수 있어요.
            </span>
          </p>
        )}
        <p>
          <b className="num">{priceText(price)}</b>을 지금 결제하고 {edition}를 바로 시작해요. 그 뒤로는 매달 같은 날 자동으로 결제해요.
        </p>
        <ul className="bill-terms">
          <li>언제든 해지할 수 있고, 해지해도 이번 결제 기간이 끝날 때까지 이용할 수 있어요. 남은 기간은 환불되지 않아요.</li>
          <li>결제에 실패하면 1·3·7일 뒤 다시 시도하고, 그래도 실패하면 구독이 종료돼요.</li>
        </ul>
        <label className="check">
          <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
          매달 자동 결제에 동의해요
        </label>
        {error && <ErrorLine text={error} />}
        <div className="actions">
          {mock && (
            <button type="button" className="btn btn--quiet" disabled={!agree || busy} onClick={() => onGo(declineKey)}>
              거절 카드로 해 보기
            </button>
          )}
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            취소
          </button>
          <button type="button" className="btn" disabled={!agree || busy} aria-busy={busy} onClick={() => onGo()}>
            <Icon d={I.check} />
            {mock ? '테스트 결제' : '카드 등록하고 결제'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

function CardDialog({ open, b, busy, error, onClose, onGo }: { open: boolean; b: BillingView; busy: boolean; error: string; onClose: () => void; onGo: () => void }) {
  const pastDue = b.subscription?.status === 'PAST_DUE';
  return (
    <Dialog open={open} title="카드 바꾸기" onClose={onClose}>
      <div className="stack-sm">
        <p>
          {b.provider === 'mock' ? '[테스트] 테스트 카드로 바꿔요.' : '새 카드를 등록하면 다음 결제부터 그 카드로 결제해요.'}
          {pastDue && ' 밀린 결제는 새 카드로 바로 다시 시도해요.'}
        </p>
        {error && <ErrorLine text={error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            취소
          </button>
          <button type="button" className="btn" disabled={busy} aria-busy={busy} onClick={onGo}>
            <Icon d={I.swap} />
            {b.provider === 'mock' ? '테스트 카드로 바꾸기' : '새 카드 등록'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/** 사용량 화면(Money.tsx) 머리의 구독 한 줄: 'PRO 구독 · 다음 결제 12월 13일 19,000원' + 요금제와 결제로 가는 단추 */
export function SubscriptionLine() {
  const s = useLoad(() => api.get<BillingView>('/me/billing').catch(() => null), []);
  const sub = s.data?.subscription;
  if (!sub || (sub.status !== 'ACTIVE' && sub.status !== 'PAST_DUE')) return null;
  const text =
    sub.status === 'PAST_DUE'
      ? '결제가 밀렸어요. 카드를 확인해 주세요.'
      : sub.cancelAtPeriodEnd
        ? `${sub.currentPeriodEnd ? fullDay(sub.currentPeriodEnd) : ''}에 끝나요 (해지 예약)`
        : `다음 결제 ${sub.currentPeriodEnd ? day(sub.currentPeriodEnd) : '-'} · ${won(sub.priceKrw)}`;
  return (
    <p className={`bill-line${sub.status === 'PAST_DUE' ? ' bill-line--warn' : ''}`}>
      <Icon d={I.receipt} />
      <b>PRO 구독</b>
      <span>{text}</span>
      <button type="button" className="text-btn" onClick={() => setQuery('settings', 'billing')}>
        요금제와 결제
        <Icon d={I.chevronRight} />
      </button>
    </p>
  );
}
