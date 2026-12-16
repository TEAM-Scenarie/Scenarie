// 코드 등록(프로모션 코드·제품 키). 사용자가 받은 코드를 계정에 등록하고, 운영자(로컬 관리자 화면)가 코드를 만들고 관리한다.
//
// [두 종류는 주는 것이 다르다]
//   프로모션 코드: 혜택 1~3개(무료 장수·단가 할인·크레딧, benefit.rules.ts) → benefit_grants (크레딧은 잔액에도 바로 더한다)
//   제품 키      : 라이선스 = 판(PRO·MAX·기업용) + 기간 → account_licenses (license.rules.ts, 아래 grantLicense)
//   라이선스는 키 말고도 두 길로 생긴다: 운영자 직접 켜기(adminGrantLicense), 자동결제 구독(grantSubscriptionLicense, domains/billing). 계산은 같다
//   둘 다 작업실이 아니라 등록한 계정에 붙는다: 요금제·AI 사용량·청구가 계정 단위라서다 (그 계정이 대표인 작업실 전부에 적용,
//   plans/billing-account.ts). 그래서 로그인한 사람은 누구나 자기 계정에 등록한다 (받을 작업실을 고르지 않는다).
//   등록 트랜잭션 안에서 혜택마다 한 행(benefit_grants)을 같이 쓴다 → 세 혜택 중 둘만 생기는 식으로 반만 적용되는 일이 없다.
//   제품 키는 라이선스 한 행을 같이 쓴다. 혜택이 실제로 쓰이는 곳은 usage/usage.service.ts (planFor·settle·quota)다.
//
// [같은 코드는 계정마다 한 번]  UNIQUE(code_id, user_id).
//
// [등록 순서와 동시성]  한 트랜잭션 안에서
//   1) 내가 이미 등록했는지 확인 → 409 CODE_ALREADY_REDEEMED
//      (마지막 남은 1회를 내가 쓴 뒤 다시 누르면 "다 썼어요"가 아니라 "이미 등록했어요"가 맞는 안내라서 횟수보다 먼저 본다)
//   2) 조건부 UPDATE: "사용 중지가 아니고, 기한 전이고, used_count < max_uses"일 때만 used_count + 1.
//      확인(SELECT)과 증가(UPDATE)를 나누면 동시에 들어온 두 요청이 둘 다 "1회 남음"을 보고 둘 다 쓴다.
//      조건을 UPDATE 문 하나에 넣으면 MySQL이 그 행을 잠그고 차례로 처리해, 두 번째 요청은 바뀐 used_count를 보고 0행이 된다.
//   3) 등록 기록 INSERT. 같은 사람이 동시에 보내 1)을 둘 다 통과해도
//      UNIQUE(code_id, user_id)가 하나를 막는다 (P2002 → 409).
//      그때 트랜잭션 전체가 취소되므로 2)에서 올린 횟수도 같이 돌아간다.
//   4) 프로모션: 혜택마다 한 행 INSERT. 제품 키: 계정 행을 잠그고 라이선스 계산·INSERT (같은 트랜잭션)
//
// [맞혀 보기 막기]  사용자별로 15분에 10번까지만 틀릴 수 있다 (core/common/utils/attempt-limiter.ts, 로그인 실패 제한과 같은 규칙).
//   없는 코드·막힌 코드·다른 종류는 모두 같은 400 INVALID_CODE로 답한다. 이유를 나누면 "있긴 한데 막힌 코드"가 드러난다.
//   서버 메모리에 센다: API 서버가 1대인 지금은 충분하고, 여러 대로 늘리면 Redis로 옮긴다 (로그인 제한과 같이).
import { applyCredit } from '../credits/credit.ledger';
import { PLAN_EDITIONS } from '../plans/plan.rules';
import { maskEmail } from '../../core/common/utils/mask-email';
import { Injectable } from '@nestjs/common';
import {
  BenefitGrant,
  PeriodUnit as DbPeriodUnit,
  Prisma,
  RedeemCode,
  RedeemCodeKind,
  LicenseSource,
  AccountLicense,
} from '../../generated/prisma/client';
import { AttemptLimiter } from '../../core/common/utils/attempt-limiter';
import { newPublicId } from '../../core/common/utils/crypto';
import { escapeLike } from '../../core/common/utils/like-pattern';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { csvLine, CSV_BOM } from '../usage/usage-csv';
import { AccessService } from '../workspaces/access.service';
import { billingAccountOf } from '../plans/billing-account';
import {
  Benefit,
  benefitLabel,
  benefitsError,
  benefitWindow,
  Edition,
  parseBenefits,
} from './benefit.rules';
import {
  currentLicense,
  EDITION_LABEL,
  KEY_EDITIONS,
  KeyEdition,
  Period,
  periodError,
  periodLabel,
  planLicense,
} from './license.rules';
import { CodeKind, codeShapeOk, formatCode, generateKey, normalizeCode } from './redeem-code.rules';
import { AdminCreateCodesDto, AdminListCodesQuery, RedeemCodeDto } from './redeem-code.schema';

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;
// 관리자 목록은 최근 것부터 이만큼만 보인다.
// shortcut: 페이지 나누기 없음, 코드가 수천 개를 넘어 찾기 어려워지면 page·size를 더한다
const ADMIN_LIST_LIMIT = 500;
// 자동으로 만드는 프로모션 코드 길이 (제품 키와 같은 글자 모음, 사람이 불러 주기 쉬운 길이)
const AUTO_PROMO_LENGTH = 10;

const INVALID_MESSAGE = '코드를 확인해 주세요. 없거나 쓸 수 없는 코드예요.';

const toKind = (k: CodeKind): RedeemCodeKind => (k === 'promo' ? 'PROMO' : 'KEY');
const fromKind = (k: RedeemCodeKind): CodeKind => (k === 'PROMO' ? 'promo' : 'key');
/** DB의 기간 두 칸 → { value, unit }. 프로모션 코드(둘 다 NULL)는 null */
const periodOf = (r: {
  periodValue: number | null;
  periodUnit: DbPeriodUnit | null;
}): Period | null =>
  r.periodValue !== null && r.periodUnit !== null
    ? { value: r.periodValue, unit: r.periodUnit === 'DAY' ? 'day' : 'month' }
    : null;

/** 계정 라이선스 한 줄 (GET /me/license·/workspaces/:wid/license의 current). active: false = 마지막으로 끝난 라이선스 */
export interface LicenseSummary {
  edition: Edition;
  startsAt: string;
  endsAt: string; // 이 시각부터 효과 없음 (끝난 것은 끝난 시각)
  active: boolean;
}

/** 라이선스가 어디서 왔는지 (account_licenses.source) */
export type LicenseSourceView = 'key' | 'admin' | 'subscription';
const SOURCE_VIEW: Record<LicenseSource, LicenseSourceView> = {
  KEY: 'key',
  ADMIN: 'admin',
  SUBSCRIPTION: 'subscription',
};

/** 라이선스 기록 한 행 (대표·관리자, 관리자 화면) */
export interface LicenseHistoryView {
  edition: Edition;
  source: LicenseSourceView; // key = 제품 키, admin = 운영자가 켬, subscription = 자동결제 구독
  startsAt: string;
  endsAt: string;
  revokedAt: string | null; // 운영자가 끝낸 시각
  status: 'active' | 'ended' | 'revoked';
  period: Period | null; // 받은 키의 기간 (운영자 켜기·구독은 null: 시작~끝으로 본다)
  code: string | null; // 받은 키 앞 5자만 (다른 관리자가 키를 옮겨 쓰지 못하게). 키가 아니면 null
  note: string | null; // 운영자 켜기의 메모 (계약 번호 등)
  createdAt: string;
}

/** GET /me/license (history 포함), 관리자 화면 */
export interface AccountLicenseView {
  current: LicenseSummary | null;
  history: LicenseHistoryView[] | null;
}

/** GET /workspaces/:wid/license  작업실에 적용되는 판 = 대표의 계정 라이선스 (멤버 누구나, 기록 없음) */
export interface WorkspaceLicenseView {
  current: LicenseSummary | null;
  owner: { userId: string; name: string }; // 요금제를 가진 대표
  mine: boolean; // 내가 그 대표인지 (화면이 '내 요금제'와 '대표 OOO님의 요금제'를 가른다)
}

/** 코드의 혜택. label은 사람이 읽는 한 줄 ('무료 AI 시안 20장') */
export type BenefitView = Benefit & { label: string };

/**
 * 계정이 받은 혜택 하나 (GET /me/benefits, 관리자 화면)
 *   status: active = 지금 효과 있음, used_up = 무료 장수를 다 씀, expired = 기간 끝남, revoked = 운영자가 거둠
 */
export interface GrantView extends BenefitView {
  id: string; // benefit_grants.public_id (관리자가 거둘 때 쓴다)
  edition: Edition | null; // 어느 판의 제품 키에서 왔는지 (프로모션 코드는 null)
  remaining: number | null; // FREE_IMAGES만: 남은 무료 장수
  startsAt: string;
  endsAt: string | null; // 기간 혜택의 끝 (이 시각부터 효과 없음). FREE_IMAGES는 null
  revokedAt: string | null;
  status: 'active' | 'used_up' | 'expired' | 'revoked';
  code: string; // 받은 코드 (제품 키는 앞 5자만: 다른 관리자가 키를 옮겨 쓰지 못하게)
  redeemedAt: string;
  redeemedBy: string; // 등록한 사람 이름
}

/** POST /me/codes 응답, GET /me/codes 항목 */
export interface RedeemedCodeView {
  code: string; // 저장 모양 (대문자, '-' 없음). 제품 키를 나눠 보여 주는 것은 화면이 한다
  kind: CodeKind;
  edition: Edition | null; // 제품 키의 판 (프로모션 코드는 null)
  period: Period | null; // 제품 키의 기간 (프로모션 코드는 null)
  note: string; // 운영자가 적은 안내 글
  benefits: BenefitView[]; // 프로모션 코드의 혜택 (제품 키는 빈 목록)
  // 제품 키: 이 등록으로 생긴(늘어난) 라이선스. endsAt = 등록 직후 계정 라이선스의 끝 (같은 판 연장이면 이어 붙인 끝)
  license: { edition: Edition; endsAt: string } | null;
  endsAt: string | null; // 프로모션: 기간 혜택들 중 가장 늦은 끝, 제품 키: 라이선스 끝 (없으면 null)
  redeemedAt: string;
}

export type AdminCodeStatus = 'active' | 'disabled' | 'expired' | 'used_up';

/** 관리자 화면의 코드 한 줄 */
export interface AdminCodeView {
  code: string;
  display: string; // 제품 키는 XXXXX-XXXXX-... (복사·안내용)
  kind: CodeKind;
  edition: Edition | null;
  period: Period | null; // 제품 키의 라이선스 기간
  note: string;
  benefits: BenefitView[]; // 프로모션 코드만 (제품 키는 빈 목록)
  maxUses: number | null;
  usedCount: number;
  expiresAt: string | null;
  disabledAt: string | null;
  createdAt: string;
  status: AdminCodeStatus;
}

export interface AdminRedemptionView {
  userId: string; // 사용자 공개 ID
  email: string; // 운영자(서버 로컬)만 보는 화면이라 가리지 않는다
  name: string;
  redeemedAt: string;
  grants: GrantView[]; // 이 등록으로 생긴 혜택들 (제품 키·혜택 이전 기록이면 빈 목록)
  license: LicenseHistoryView | null; // 제품 키: 이 등록으로 생긴 라이선스 행
}

/** 지금 이 코드의 상태. 여러 조건이 겹치면 운영자가 손댈 수 있는 것(사용 중지)부터 보인다 */
export function codeStatus(c: RedeemCode, now = new Date()): AdminCodeStatus {
  if (c.disabledAt) return 'disabled';
  if (c.expiresAt && c.expiresAt <= now) return 'expired';
  if (c.maxUses !== null && c.usedCount >= c.maxUses) return 'used_up';
  return 'active';
}

@Injectable()
export class RedeemCodeService {
  private readonly limiter = new AttemptLimiter(WINDOW_MS, MAX_FAILURES);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
  ) {}

  // ---------- 사용자 ----------

  /**
   * 코드 등록 (내 계정에). 실패: 400 VALIDATION_FAILED(모양) · 400 INVALID_CODE ·
   * 409 CODE_ALREADY_REDEEMED(이미 등록) · 409 CODE_USED_UP · 409 LICENSE_ACTIVE · 429 TOO_MANY_REQUESTS (details[0].retryAfterSeconds)
   */
  async redeem(userId: bigint, dto: RedeemCodeDto, now = new Date()): Promise<RedeemedCodeView> {
    if (!codeShapeOk(dto.kind, dto.code)) {
      // 프로모션 코드 모양은 DTO가 이미 봤으므로 여기 오는 것은 25자가 아닌 제품 키뿐이다
      throw new AppException('VALIDATION_FAILED', '제품 키는 영문과 숫자 25자예요.');
    }
    // 시도를 먼저 1회 기록한다 (동시에 여러 개를 보내도 한 구간에 확인까지 가는 시도가 10번을 넘지 않게, LoginAttemptService와 같은 이유).
    // 성공하면 되돌린다: 맞는 코드를 여러 개 등록하는 사람을 막을 이유가 없다. 틀린 코드·409는 그대로 센다
    const key = String(userId);
    const retryAfterMs = this.limiter.tryAcquire(key, now.getTime());
    if (retryAfterMs > 0) {
      throw new AppException(
        'TOO_MANY_REQUESTS',
        `코드를 너무 많이 틀렸어요. ${Math.ceil(retryAfterMs / 60_000)}분 뒤에 다시 해 주세요.`,
        // 초 단위는 올림한다 (내림하면 그 시각에 다시 보내도 아직 막혀 있을 수 있다, 로그인 429와 같은 계산)
        [{ retryAfterSeconds: Math.ceil(retryAfterMs / 1000) }],
      );
    }
    try {
      const view = await this.redeemOnce(userId, dto, now);
      this.limiter.release(key, now.getTime());
      return view;
    } catch (e) {
      // 서버 쪽 오류(DB 장애 등)는 틀린 시도가 아니므로 되돌린다 (요청하는 쪽이 마음대로 일으킬 수 없어 제한이 느슨해지지 않는다)
      if (!(e instanceof AppException)) this.limiter.release(key, now.getTime());
      throw e;
    }
  }

  private async redeemOnce(
    userId: bigint,
    dto: RedeemCodeDto,
    now: Date,
  ): Promise<RedeemedCodeView> {
    const row = await this.prisma.redeemCode.findUnique({ where: { code: dto.code } });
    // 횟수를 다 쓴 코드(used_up)는 여기서 거르지 않는다: 내가 이미 등록한 코드면 "이미 등록했어요"가 먼저다 (트랜잭션 안에서 가린다)
    const status = row && codeStatus(row, now);
    if (!row || row.kind !== toKind(dto.kind) || status === 'disabled' || status === 'expired') {
      throw new AppException('INVALID_CODE', INVALID_MESSAGE);
    }

    const benefits = parseBenefits(row.benefits);
    const period = periodOf(row);
    // 판·기간이 없는 제품 키는 라이선스를 줄 수 없다 (라이선스 이전에 만든 옛 키). 없는 코드와 같이 답한다.
    if (row.kind === 'KEY' && (!row.edition || !period)) {
      throw new AppException('INVALID_CODE', INVALID_MESSAGE);
    }
    let endsAt = latestEnd(benefits.map((b) => benefitWindow(b, now).endsAt));
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        if (row.kind === 'KEY') {
          // 제품 키: 계정 행을 트랜잭션의 첫 문장으로 잠근다 (grantLicense 주석).
          // 첫 문장이어야 하는 이유: MySQL(REPEATABLE READ)은 첫 일반 SELECT 때 읽기 시점(스냅숏)을 고정한다.
          // 다른 SELECT 뒤에 잠그면 잠금을 기다린 뒤에도 앞선 트랜잭션이 넣은 라이선스 행이 안 보여 연장이 사라진다.
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
        }
        const mine = await tx.codeRedemption.findUnique({
          where: { codeId_userId: { codeId: row.id, userId } },
        });
        if (mine) throw new AppException('CODE_ALREADY_REDEEMED', '이미 등록한 코드예요.');

        // 위 [등록 순서와 동시성] 2). 기한·사용 중지도 이 문장에서 다시 본다 (위 SELECT 뒤에 운영자가 막았을 수 있다)
        const updated = await tx.$executeRaw`
          UPDATE redeem_codes SET used_count = used_count + 1
          WHERE id = ${row.id} AND disabled_at IS NULL
            AND (expires_at IS NULL OR expires_at > ${now})
            AND (max_uses IS NULL OR used_count < max_uses)`;
        if (updated === 0) {
          // 잠그며 읽어 방금 커밋된 값을 본다: 일반 SELECT는 이 트랜잭션의 첫 읽기 시점(스냅숏) 값이라
          // 동시에 들어온 다른 사람이 마지막 1회를 먼저 쓴 경우에도 남은 횟수가 있어 보여 '쓸 수 없는 코드'로 잘못 답했다
          const [latest] = await tx.$queryRaw<
            {
              used_count: number;
              max_uses: number | null;
              disabled_at: Date | null;
              expires_at: Date | null;
            }[]
          >`SELECT used_count, max_uses, disabled_at, expires_at FROM redeem_codes WHERE id = ${row.id} FOR UPDATE`;
          const fresh = {
            ...row,
            usedCount: Number(latest.used_count),
            maxUses: latest.max_uses === null ? null : Number(latest.max_uses),
            disabledAt: latest.disabled_at,
            expiresAt: latest.expires_at,
          };
          if (codeStatus(fresh, now) === 'used_up') {
            throw new AppException('CODE_USED_UP', '사용 횟수를 다 쓴 코드예요.');
          }
          throw new AppException('INVALID_CODE', INVALID_MESSAGE);
        }
        const redemption = await tx.codeRedemption.create({
          data: { codeId: row.id, userId, createdAt: now },
        });
        if (row.edition && period) {
          // 제품 키: 라이선스만 (혜택 없음)
          ({ endsAt } = await this.grantLicense(tx, {
            userId,
            source: 'KEY',
            edition: row.edition,
            period,
            codeId: row.id,
            redemptionId: redemption.id,
            now,
          }));
          return redemption;
        }
        // 혜택 숫자는 코드에서 복사한다: 나중에 코드가 바뀌거나 막혀도 이미 준 혜택은 그대로다.
        // 혜택마다 한 행. 같은 트랜잭션이라 하나라도 실패하면 등록 전체가 취소된다 (파일 상단 [혜택])
        await tx.benefitGrant.createMany({
          data: benefits.map((b) => ({
            publicId: newPublicId(),
            userId,
            codeId: row.id,
            redemptionId: redemption.id,
            type: b.type,
            amount: b.amount,
            months: b.months,
            remaining: b.type === 'FREE_IMAGES' ? b.amount : null,
            ...benefitWindow(b, now),
            createdAt: now,
          })),
        });
        // 크레딧 쿠폰은 등록하는 순간 잔액에 더한다 (혜택 행은 무엇을 받았는지 기록으로 남는다). 같은 트랜잭션이라 등록이 취소되면 함께 취소된다
        for (const b of benefits.filter((x) => x.type === 'CREDIT')) {
          await applyCredit(tx, userId, b.amount, { source: 'PROMO', reason: `코드 ${row.code}` });
        }
        return redemption;
      });
      return {
        code: row.code,
        kind: fromKind(row.kind),
        edition: row.edition,
        period,
        note: row.note,
        benefits: withLabels(benefits),
        license:
          row.edition && endsAt ? { edition: row.edition, endsAt: endsAt.toISOString() } : null,
        endsAt: endsAt?.toISOString() ?? null,
        redeemedAt: created.createdAt.toISOString(),
      };
    } catch (e) {
      // 같은 사람이 동시에 보낸 경우 (위 3)
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new AppException('CODE_ALREADY_REDEEMED', '이미 등록한 코드예요.');
      }
      throw e;
    }
  }

  /**
   * 계정 라이선스 주기 (license.rules.ts planLicense). 제품 키(redeemOnce)·운영자 켜기(adminGrantLicense)·
   * 구독 결제(grantSubscriptionLicense)가 같이 쓴다.
   * 부르는 쪽이 트랜잭션의 첫 문장으로 계정 행(users)을 FOR UPDATE로 잠가 두어야 한다.
   * 잠그는 이유: 같은 계정에 라이선스 두 건이 동시에 들어오면 둘 다 "라이선스 없음"을 보고
   * 각자 지금부터 기간을 시작해 연장이 사라진다. 잠그면 두 번째는 첫 번째가 끝난 뒤 읽는다.
   * @returns 그 뒤 계정 라이선스의 끝, 같은 판 연장이었는지
   */
  private async grantLicense(
    tx: Prisma.TransactionClient,
    a: {
      userId: bigint;
      source: LicenseSource;
      edition: Edition;
      period: Period;
      codeId?: bigint;
      redemptionId?: bigint;
      note?: string;
      now: Date;
    },
  ): Promise<{ endsAt: Date; extended: boolean }> {
    const { userId, edition, period } = a;
    const rows = await tx.accountLicense.findMany({ where: { userId } });
    // 기준 시각은 이미 있는 행의 시작보다 앞서지 않게 한다. 요청 시각(a.now)은 잠금을 기다리기 전에 정해져서,
    // 늦게 잠금을 받은 요청이 앞 요청이 방금 만든 라이선스(시작 = 앞 요청 시각)를 "아직 시작 전"으로 보고 이전 판을 지금 것으로 착각하면
    // 판을 바꾸는 것으로 계산해 앞 요청의 기간을 지워 버린다 (다른 판 위에 같은 판 키 두 개가 동시에 오면 실제로 났다)
    const now = new Date(Math.max(a.now.getTime(), ...rows.map((l) => l.startsAt.getTime())));
    const cur = currentLicense(rows, now);
    const live = cur?.active ? cur : null;
    const plan = planLicense(live, edition, period, now);
    // 제품 키로 판을 낮추지 않는다 (구독 결제의 HIGHER_EDITION_ACTIVE와 같은 이유). 운영자 켜기(ADMIN)는 일부러 판을 바꿀 수 있다.
    // 순서는 FREE → PRO → MAX → 기업용 (plan.rules.ts PLAN_EDITIONS)
    if (
      a.source === 'KEY' &&
      live &&
      PLAN_EDITIONS.indexOf(live.edition) > PLAN_EDITIONS.indexOf(edition)
    ) {
      throw new AppException(
        'LICENSE_ACTIVE',
        `이 계정은 ${EDITION_LABEL[live.edition]} 라이선스를 쓰고 있어 ${EDITION_LABEL[edition]} 키를 등록할 수 없어요.`,
      );
    }
    if (plan.endLiveNow) {
      // 판이 바뀐다: 효과 있는 이전 행을 지금 끝낸다 (지우지 않는다, 스키마 주석)
      await tx.accountLicense.updateMany({
        where: { userId, revokedAt: null, endsAt: { gt: now } },
        data: { endsAt: now },
      });
    }
    await tx.accountLicense.create({
      data: {
        userId,
        edition,
        source: a.source,
        startsAt: plan.startsAt,
        endsAt: plan.endsAt,
        codeId: a.codeId ?? null,
        redemptionId: a.redemptionId ?? null,
        note: a.note ?? null,
        createdAt: now,
      },
    });
    // 키·운영자로 구독 판보다 높은 판을 켰으면, 진행 중인 낮은 판 구독은 이번 기간 끝에 끝나게 예약한다.
    // 그대로 두면 다음 갱신이 낮은 판 요금을 결제하고(billing renew는 이제 막지만) 사용자는 해지 예약을 모른 채 구독이 남아 보인다.
    // 잠금 순서는 users → subscriptions (부르는 쪽이 계정 행을 먼저 잠갔다, 위 주석). 구독이 준 라이선스(SUBSCRIPTION)는 해당 없음
    if (a.source !== 'SUBSCRIPTION') {
      const lower = PLAN_EDITIONS.slice(1, PLAN_EDITIONS.indexOf(edition)) as Edition[];
      if (lower.length > 0)
        await tx.subscription.updateMany({
          where: { userId, status: { in: ['ACTIVE', 'PAST_DUE'] }, edition: { in: lower } },
          data: { cancelAtPeriodEnd: true },
        });
    }
    const extended = live !== null && !plan.endLiveNow;
    return { endsAt: plan.endsAt, extended };
  }

  /**
   * 자동결제 구독의 결제 한 번 → PRO 라이선스 (domains/billing/billing.service.ts settle). 같은 트랜잭션의 첫 문장으로
   * 계정 행을 잠가 둔 뒤 부른다 (grantLicense 주석). 기간 = 이 결제로 산 날 수 (청구서의 기간 끝 - 시작, 한국은 서머타임이 없어 정수 일).
   * 날 수로 주는 이유: '1개월'을 라이선스 끝에 더하면 31일에 시작한 구독의 결제일(기준일 + N개월, 짧은 달은 말일)과 라이선스 끝이
   * 달마다 조금씩 어긋나 결제 전에 라이선스가 끊기는 날이 생긴다. 같은 날 수를 더하면 둘이 같이 간다.
   * 규칙은 키·운영자 켜기와 같다: 같은 판(PRO 키·운영자 PRO)이 살아 있으면 그 끝에 이어 붙이고, 다른 판이면 그 판을 지금 끝내고 지금부터.
   * 키·운영자로 구독 판보다 높은 판을 쓰는 중이면 부르지 않는다 (billing.service.ts가 결제 전에 409 HIGHER_EDITION_ACTIVE, 결과를 기다리는 사이 켜졌으면 settle이 다시 보고 주지 않는다).
   */
  async grantSubscriptionLicense(
    tx: Prisma.TransactionClient,
    a: { userId: bigint; edition: 'PRO' | 'MAX'; days: number; now: Date },
  ): Promise<{ endsAt: Date; extended: boolean }> {
    return this.grantLicense(tx, {
      userId: a.userId,
      source: 'SUBSCRIPTION',
      edition: a.edition, // 구독한 판 (PRO·MAX). 판을 바꾼 뒤 첫 결제면 다른 판이라 이전 것을 지금 끝내고 새 판으로 (grantLicense)
      period: { value: a.days, unit: 'day' },
      now: a.now,
    });
  }

  /**
   * GET /workspaces/:wid/license  작업실에 적용되는 판 = 대표의 계정 라이선스. 작업실 멤버는 누구나 본다 (화면 배지).
   * 기록(어느 키로 언제 받았는지)은 계정 주인만 GET /me/license로 본다: 청구·계약에 가까운 개인 정보라서다.
   */
  async workspaceLicense(
    userId: bigint,
    wid: string,
    now = new Date(),
  ): Promise<WorkspaceLicenseView> {
    const member = await this.access.requireWorkspaceRole(userId, wid, 'MEMBER');
    const ownerId = await billingAccountOf(this.prisma, member.workspaceId);
    const owner = await this.prisma.user.findUniqueOrThrow({
      where: { id: ownerId },
      select: { publicId: true, name: true, nickname: true },
    });
    const view = await this.licenseOf(ownerId, false, now);
    return {
      current: view.current,
      owner: { userId: owner.publicId, name: owner.nickname ?? owner.name },
      mine: ownerId === userId,
    };
  }

  /** GET /me/license  내 계정 라이선스 + 기록. 운영자 켜기의 메모(계약 번호 등)는 운영자 화면에만: 고객 API에서는 가린다 */
  async myLicense(userId: bigint, now = new Date()): Promise<AccountLicenseView> {
    const view = await this.licenseOf(userId, true, now);
    return { ...view, history: view.history?.map((h) => ({ ...h, note: null })) ?? null };
  }

  /** 라이선스 한 줄 + (원하면) 기록. 관리자 화면(src/admin/admin.service.ts)도 같이 쓴다 */
  async licenseOf(
    userId: bigint,
    withHistory: boolean,
    now = new Date(),
  ): Promise<AccountLicenseView> {
    const rows = await this.prisma.accountLicense.findMany({
      where: { userId },
      orderBy: { id: 'desc' },
      take: ADMIN_LIST_LIMIT,
      include: { code: true },
    });
    const cur = currentLicense(rows, now);
    return {
      current: cur && {
        edition: cur.edition,
        startsAt: cur.startsAt.toISOString(),
        endsAt: cur.endsAt.toISOString(),
        active: cur.active,
      },
      history: withHistory ? rows.map((l) => licenseHistoryView(l, now)) : null,
    };
  }

  /**
   * 관리자: 라이선스 끝내기. 효과 있는 행 모두 revoked_at = 지금 (ends_at은 원래 끝을 기록으로 남긴다).
   * 이미 끝난 계정이면 바뀌는 것 없이 그대로 돌려준다. 자동결제 구독도 함께 끝낸다 (billing adminRefund endLicense와 같다).
   */
  async adminRevokeLicense(userId: bigint, now = new Date()): Promise<AccountLicenseView> {
    await this.prisma.$transaction(async (tx) => {
      // 결제(갱신·환불)·grantLicense와 같은 순서로 잠근다: users → subscriptions.
      //   잠그지 않으면 grantLicense가 끝내기 전 행을 '효과 있음'으로 읽고 그 끝에 이어 붙여 끝낸 기간을 되살린다
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM subscriptions WHERE user_id = ${userId} FOR UPDATE`;
      await tx.accountLicense.updateMany({
        where: { userId, revokedAt: null, endsAt: { gt: now } },
        data: { revokedAt: now },
      });
      // 구독을 그대로 두면 다음 갱신 점검이 카드를 결제하고 PRO를 다시 준다 (billing LIVE + INCOMPLETE)
      await tx.subscription.updateMany({
        where: { userId, status: { in: ['ACTIVE', 'PAST_DUE', 'INCOMPLETE'] } },
        data: {
          status: 'CANCELED',
          canceledAt: now,
          cancelAtPeriodEnd: false,
          billingKeyEnc: null,
          nextRetryAt: null,
        },
      });
    });
    return this.licenseOf(userId, true, now);
  }

  /**
   * 관리자: 라이선스 켜기 (영업으로 맺은 계약처럼 키 없이). 제품 키 등록과 같은 규칙 (같은 판이면 끝에 이어 붙이고, 다른 판이면 지금부터).
   * 판은 KEY_EDITIONS 중 하나 (DTO가 먼저 400). 탈퇴한 계정은 404: 더 쓸 수 없는 계정에 계약을 붙일 일은 없다.
   * 실패: 400 VALIDATION_FAILED(기간 범위) · 404 USER_NOT_FOUND
   */
  async adminGrantLicense(
    publicId: string,
    edition: KeyEdition,
    period: Period,
    note: string,
    now = new Date(),
  ): Promise<
    AccountLicenseView & {
      endsAt: string;
      extended: boolean;
      before: AccountLicenseView['current'];
    }
  > {
    const wrong = periodError(period);
    if (wrong) throw new AppException('VALIDATION_FAILED', wrong);
    if (!KEY_EDITIONS.includes(edition)) {
      throw new AppException('VALIDATION_FAILED', '운영자는 PRO·MAX·ENTERPRISE만 켤 수 있어요.');
    }
    const u = await this.prisma.user.findFirst({
      where: { publicId, deletedAt: null },
      select: { id: true },
    });
    if (!u) throw new AppException('USER_NOT_FOUND', '사용자를 찾을 수 없어요.');
    // 켜기 전 라이선스: 관리자 감사 기록에 '무엇에서 무엇으로'를 남기려고 (admin-plans.controller.ts grant)
    const before = (await this.licenseOf(u.id, false, now)).current;
    const done = await this.prisma.$transaction(async (tx) => {
      // 첫 문장으로 잠근다 (redeemOnce와 같은 이유: REPEATABLE READ의 읽기 시점이 잠금 뒤에 정해지게)
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${u.id} FOR UPDATE`;
      return this.grantLicense(tx, {
        userId: u.id,
        source: 'ADMIN',
        edition,
        period,
        note: note || undefined,
        now,
      });
    });
    return {
      ...(await this.licenseOf(u.id, true, now)),
      endsAt: done.endsAt.toISOString(),
      extended: done.extended,
      before,
    };
  }

  /** GET /me/codes  내가 등록한 코드 (최근 순) */
  async listMine(userId: bigint): Promise<RedeemedCodeView[]> {
    const rows = await this.prisma.codeRedemption.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { code: true, grants: true, licenses: true },
    });
    return rows.map((r) => {
      const lic = r.licenses[0]; // 제품 키 등록 1건 = 라이선스 1행
      const endsAt = lic ? lic.endsAt : latestEnd(r.grants.map((g) => g.endsAt));
      return {
        code: r.code.code,
        kind: fromKind(r.code.kind),
        edition: r.code.edition,
        period: periodOf(r.code),
        note: r.code.note,
        benefits: withLabels(parseBenefits(r.code.benefits)),
        license: lic ? { edition: lic.edition, endsAt: lic.endsAt.toISOString() } : null,
        endsAt: endsAt?.toISOString() ?? null,
        redeemedAt: r.createdAt.toISOString(),
      };
    });
  }

  /** GET /me/benefits  내 계정이 받은 혜택 (최근 순, 끝난 것·거둔 것 포함) */
  async myBenefits(userId: bigint, now = new Date()): Promise<GrantView[]> {
    const grants = await this.prisma.benefitGrant.findMany({
      where: { userId },
      orderBy: { id: 'desc' },
      take: ADMIN_LIST_LIMIT,
      include: { code: true, redemption: true },
    });
    const names = await this.userNames(grants.map((g) => g.redemption.userId));
    return grants.map((g) => this.grantView(g, names.get(g.redemption.userId) ?? '', now));
  }

  // ---------- 로컬 관리자 (src/admin) ----------

  async adminList(query: AdminListCodesQuery, now = new Date()): Promise<AdminCodeView[]> {
    const rows = await this.prisma.redeemCode.findMany({
      where: this.adminWhere(query, now),
      orderBy: { createdAt: 'desc' },
      take: ADMIN_LIST_LIMIT,
    });
    return rows.map((r) => this.adminView(r, now));
  }

  /** 종류별 코드 수 (관리자 화면 탭 옆 숫자). 목록은 500개까지만 주므로 수는 따로 센다 */
  async adminCounts(): Promise<{ promo: number; key: number }> {
    const rows = await this.prisma.redeemCode.groupBy({ by: ['kind'], _count: { _all: true } });
    const of = (k: RedeemCodeKind) => rows.find((r) => r.kind === k)?._count._all ?? 0;
    return { promo: of('PROMO'), key: of('KEY') };
  }

  /**
   * 코드 만들기. 만든 코드를 그대로 돌려준다 (운영자가 바로 복사·CSV로 받게).
   * 제품 키는 겹치지 않게 뽑지만(32^25), 혹시 이미 있는 키와 같으면 skipDuplicates로 건너뛰고 모자란 만큼 다시 뽑는다.
   */
  async adminCreate(dto: AdminCreateCodesDto, now = new Date()): Promise<AdminCodeView[]> {
    const kind = toKind(dto.kind);
    const count = dto.count ?? 1;
    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    if (expiresAt && expiresAt <= now) {
      throw new AppException('VALIDATION_FAILED', '기한은 지금보다 뒤여야 해요.');
    }
    // 제품 키는 한 사람용이 기본이다. 프로모션은 여러 사람이 같이 쓰는 것이 기본이다 (null = 제한 없음)
    const maxUses = dto.maxUses ?? (kind === 'KEY' ? 1 : null);
    // 두 종류는 주는 것이 다르다 (파일 상단): 제품 키 = 판 + 기간, 프로모션 코드 = 혜택. 섞어 보내면 400
    let benefits: Benefit[] = [];
    if (kind === 'KEY') {
      if (dto.benefits !== undefined) {
        throw new AppException(
          'VALIDATION_FAILED',
          '제품 키에는 혜택을 넣지 않아요. 요금제와 기간만 정해 주세요.',
        );
      }
      if (!dto.edition) {
        throw new AppException(
          'VALIDATION_FAILED',
          '제품 키의 요금제(PRO·MAX·ENTERPRISE)를 골라 주세요.',
        );
      }
      if (!dto.period) throw new AppException('VALIDATION_FAILED', '제품 키의 기간을 정해 주세요.');
      const wrongPeriod = periodError(dto.period);
      if (wrongPeriod) throw new AppException('VALIDATION_FAILED', wrongPeriod);
    } else {
      // 판·기간은 제품 키에만: 프로모션 코드는 여러 사람이 나눠 쓰는 행사용이라 라이선스를 주지 않는다
      if (dto.edition || dto.period) {
        throw new AppException(
          'VALIDATION_FAILED',
          '프로모션 코드에는 요금제와 기간을 정하지 않아요.',
        );
      }
      benefits = (dto.benefits ?? []).map((b) => ({
        type: b.type,
        amount: b.amount,
        months: b.months ?? null,
      }));
      const wrong = benefitsError(benefits);
      if (wrong) throw new AppException('VALIDATION_FAILED', wrong);
    }
    const periodUnit: DbPeriodUnit | null = dto.period
      ? dto.period.unit === 'day'
        ? 'DAY'
        : 'MONTH'
      : null;
    const base = {
      kind,
      edition: dto.edition ?? null,
      periodValue: dto.period?.value ?? null,
      periodUnit,
      note: dto.note,
      maxUses,
      expiresAt,
      benefits: benefits as unknown as Prisma.InputJsonArray,
    };

    if (kind === 'PROMO') {
      if (count !== 1) {
        throw new AppException(
          'VALIDATION_FAILED',
          '프로모션 코드는 한 번에 하나만 만들 수 있어요.',
        );
      }
      const code = dto.code ?? generateKey().slice(0, AUTO_PROMO_LENGTH);
      try {
        const row = await this.prisma.redeemCode.create({ data: { ...base, code } });
        return [this.adminView(row, now)];
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          throw new AppException(
            'VALIDATION_FAILED',
            '이미 있는 코드예요. 다른 글자로 만들어 주세요.',
          );
        }
        throw e;
      }
    }

    if (dto.code) {
      throw new AppException('VALIDATION_FAILED', '제품 키는 서버가 만들어요. code를 비워 주세요.');
    }
    const made: string[] = [];
    while (made.length < count) {
      const batch = Array.from({ length: count - made.length }, generateKey);
      // createMany는 넣은 행을 돌려주지 않으므로, 실제로 들어간 키는 아래에서 다시 읽어 확인한다
      await this.prisma.redeemCode.createMany({
        data: batch.map((code) => ({ ...base, code, createdAt: now })),
        skipDuplicates: true,
      });
      const inserted = await this.prisma.redeemCode.findMany({
        where: { code: { in: batch }, createdAt: now },
        select: { code: true },
      });
      made.push(...inserted.map((r) => r.code));
    }
    const rows = await this.prisma.redeemCode.findMany({
      where: { code: { in: made } },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => this.adminView(r, now));
  }

  /** 사용 중지·다시 켜기. 이미 등록한 사람의 기록은 그대로 둔다 (새 등록만 막는다) */
  async adminSetDisabled(
    code: string,
    disabled: boolean,
    now = new Date(),
  ): Promise<AdminCodeView> {
    const row = await this.prisma.redeemCode.findUnique({ where: { code } });
    if (!row) throw new AppException('NOT_FOUND', '코드를 찾을 수 없어요.');
    const updated = await this.prisma.redeemCode.update({
      where: { id: row.id },
      data: { disabledAt: disabled ? (row.disabledAt ?? now) : null },
    });
    return this.adminView(updated, now);
  }

  /**
   * 관리자: 코드 지우기 (제품 키·프로모션 코드). 지울 수 있는 코드는 둘이다.
   *   - 아무도 등록하지 않은 코드 (잘못 만든 코드)
   *   - 등록됐지만 그 코드로 생긴 혜택·라이선스를 모두 거둔 코드 (회수한 코드): 더는 효과가 없으니 등록 기록·거둔 혜택·라이선스 행을 같이 지운다.
   *     '이 라이선스는 어디서 왔나'는 거둔 행이라 계산에 쓰이지 않고, 누가 언제 지웠는지는 관리자 감사 기록(code.delete)에 남는다.
   * 아직 살아 있는 혜택·라이선스가 하나라도 있으면 409 CODE_IN_USE (먼저 거두거나 '사용 중지'로 막는다).
   * 여러 개를 한 번에 지울 때는 하나라도 막히면 아무것도 지우지 않는다 (반쯤 지워진 상태를 남기지 않게).
   * 동시에 누가 등록하는 경우: 읽은 used_count와 같을 때만 코드를 지우고, 지운 수가 다르면 트랜잭션을 되돌린다
   */
  async adminDelete(codes: string[]): Promise<{ deleted: { code: string; kind: string }[] }> {
    const unique = [...new Set(codes)];
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.redeemCode.findMany({
        where: { code: { in: unique } },
        select: {
          id: true,
          code: true,
          kind: true,
          usedCount: true,
          _count: {
            select: {
              grants: { where: { revokedAt: null } },
              licenses: { where: { revokedAt: null } },
            },
          },
        },
      });
      if (rows.length !== unique.length)
        throw new AppException('NOT_FOUND', '코드를 찾을 수 없어요.');
      const live = rows.filter((r) => r._count.grants > 0 || r._count.licenses > 0);
      if (live.length > 0)
        throw new AppException(
          'CODE_IN_USE',
          live.length === rows.length && rows.length === 1
            ? '아직 효과가 남은 코드라 지울 수 없어요. 등록한 사람의 혜택·라이선스를 먼저 거둬 주세요.'
            : `아직 효과가 남은 코드 ${live.length}개가 있어 지우지 않았어요. 그 코드의 혜택·라이선스를 먼저 거둬 주세요.`,
        );
      const ids = rows.map((r) => r.id);
      // 외래 키 순서대로: 혜택·라이선스 → 등록 기록 → 코드 (모두 거둔 행만 남아 있다)
      await tx.benefitGrant.deleteMany({ where: { codeId: { in: ids } } });
      await tx.accountLicense.deleteMany({ where: { codeId: { in: ids } } });
      await tx.codeRedemption.deleteMany({ where: { codeId: { in: ids } } });
      let deleted = 0;
      for (const r of rows) {
        const del = await tx.redeemCode.deleteMany({ where: { id: r.id, usedCount: r.usedCount } });
        deleted += del.count;
      }
      if (deleted !== rows.length)
        throw new AppException('CODE_IN_USE', '지우는 사이에 등록된 코드가 있어 지우지 않았어요.');
      return { deleted: rows.map((r) => ({ code: r.code, kind: r.kind })) };
    });
  }

  /** 이 코드를 등록한 계정 (최근 순) */
  async adminRedemptions(code: string, now = new Date()): Promise<AdminRedemptionView[]> {
    const row = await this.prisma.redeemCode.findUnique({ where: { code } });
    if (!row) throw new AppException('NOT_FOUND', '코드를 찾을 수 없어요.');
    const list = await this.prisma.codeRedemption.findMany({
      where: { codeId: row.id },
      orderBy: { createdAt: 'desc' },
      take: ADMIN_LIST_LIMIT,
      include: {
        grants: { orderBy: { id: 'asc' }, include: { code: true } },
        licenses: { include: { code: true } },
      },
    });
    // user_id에 외래 키가 없어(스키마 주석) 관계로 묶지 않고 따로 읽는다
    const users = await this.prisma.user.findMany({
      where: { id: { in: list.map((r) => r.userId) } },
      select: {
        id: true,
        publicId: true,
        email: true,
        name: true,
      },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    return list.map((r) => {
      const u = byId.get(r.userId);
      const lic = r.licenses[0];
      return {
        userId: u?.publicId ?? '',
        // 관리자 목록이라 이메일은 가린다 (전체는 관리자 사용자 상세에서, 그 조회는 조회 기록에 남는다)
        email: u ? maskEmail(u.email) : '(없는 사용자)',
        name: u?.name ?? '',
        redeemedAt: r.createdAt.toISOString(),
        grants: r.grants.map((g) => this.grantView({ ...g, redemption: r }, u?.name ?? '', now)),
        license: lic ? licenseHistoryView(lic, now) : null,
      };
    });
  }

  /**
   * POST /api/grants/:id/revoke  혜택 거두기. 그 뒤로는 효과가 없다: 남은 무료 장수는 쓰이지 않고, 할인은 다음 예약부터 빠진다.
   * 이미 무료·할인으로 처리된 지난 사용량은 고치지 않는다 (원장 행은 바꾸지 않는다, usage.service.ts 상단).
   * 생성 중인 작업은 확정될 때 남은 무료 장수가 없는 것으로 보고 유료로 확정된다. 이미 거둔 혜택이면 그대로 돌려준다.
   */
  async adminRevokeGrant(publicId: string, now = new Date()): Promise<GrantView> {
    const g = await this.prisma.benefitGrant.findUnique({ where: { publicId } });
    if (!g) throw new AppException('NOT_FOUND', '혜택을 찾을 수 없어요.');
    // 조건부 update: 이미 거둔 시각을 덮어쓰지 않는다
    await this.prisma.benefitGrant.updateMany({
      where: { id: g.id, revokedAt: null },
      data: { revokedAt: now },
    });
    const fresh = await this.prisma.benefitGrant.findUniqueOrThrow({
      where: { id: g.id },
      include: { code: true, redemption: true },
    });
    const names = await this.userNames([fresh.redemption.userId]);
    return this.grantView(fresh, names.get(fresh.redemption.userId) ?? '', now);
  }

  /** 목록과 같은 조건의 CSV (UTF-8 BOM, 엑셀에서 한글이 깨지지 않게). 수식으로 읽힐 글자는 usage-csv.ts csvCell이 막는다 */
  async adminCsv(query: AdminListCodesQuery, now = new Date()): Promise<string> {
    const list = await this.adminList(query, now);
    const header = csvLine([
      '코드',
      '종류',
      '요금제',
      '기간',
      '상태',
      '혜택',
      '혜택 설명',
      '최대 사용',
      '사용',
      '기한',
      '만든 시각',
    ]);
    const lines = list.map((c) =>
      csvLine([
        c.display,
        c.kind,
        c.edition ?? '',
        c.period ? periodLabel(c.period) : '',
        c.status,
        c.benefits.map((b) => b.label).join(' + '),
        c.note,
        c.maxUses ?? '',
        c.usedCount,
        c.expiresAt ?? '',
        c.createdAt,
      ]),
    );
    return CSV_BOM + header + lines.join('');
  }

  private adminWhere(q: AdminListCodesQuery, now: Date): Prisma.RedeemCodeWhereInput {
    const and: Prisma.RedeemCodeWhereInput[] = [];
    if (q.kind) and.push({ kind: toKind(q.kind) });
    if (q.edition) and.push({ edition: q.edition });
    if (q.q) {
      // 코드는 대문자·'-' 없이 저장하므로 검색어도 같은 모양으로 바꿔 찾는다 (붙여 넣은 XXXXX-XXXXX도 찾게)
      and.push({
        OR: [
          { code: { contains: escapeLike(normalizeCode(q.q)) } },
          { note: { contains: escapeLike(q.q) } },
        ],
      });
    }
    // 열끼리 비교(used_count < max_uses)는 Prisma의 필드 참조로 쓴다
    const used = this.prisma.redeemCode.fields.maxUses;
    const notExpired: Prisma.RedeemCodeWhereInput = {
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    };
    switch (q.status) {
      case 'disabled':
        and.push({ disabledAt: { not: null } });
        break;
      case 'expired':
        and.push({ disabledAt: null, expiresAt: { lte: now } });
        break;
      case 'used_up':
        and.push(
          { disabledAt: null, maxUses: { not: null }, usedCount: { gte: used } },
          notExpired,
        );
        break;
      case 'active':
        and.push(
          { disabledAt: null, OR: [{ maxUses: null }, { usedCount: { lt: used } }] },
          notExpired,
        );
        break;
    }
    return { AND: and };
  }

  private adminView(r: RedeemCode, now: Date): AdminCodeView {
    return {
      code: r.code,
      display: r.kind === 'KEY' ? formatCode(r.code) : r.code,
      kind: fromKind(r.kind),
      edition: r.edition,
      period: periodOf(r),
      note: r.note,
      benefits: withLabels(parseBenefits(r.benefits)),
      maxUses: r.maxUses,
      usedCount: r.usedCount,
      expiresAt: r.expiresAt?.toISOString() ?? null,
      disabledAt: r.disabledAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
      status: codeStatus(r, now),
    };
  }

  private grantView(
    g: BenefitGrant & { code: RedeemCode; redemption: { createdAt: Date } },
    redeemedBy: string,
    now: Date,
  ): GrantView {
    const benefit: Benefit = { type: g.type, amount: g.amount, months: g.months };
    let status: GrantView['status'] = 'active';
    if (g.revokedAt) status = 'revoked';
    else if (g.type === 'FREE_IMAGES' && (g.remaining ?? 0) === 0) status = 'used_up';
    else if (g.endsAt && g.endsAt <= now) status = 'expired';
    return {
      ...benefit,
      label: benefitLabel(benefit),
      id: g.publicId,
      edition: g.code.edition,
      remaining: g.remaining,
      startsAt: g.startsAt.toISOString(),
      endsAt: g.endsAt?.toISOString() ?? null,
      revokedAt: g.revokedAt?.toISOString() ?? null,
      status,
      code: g.code.kind === 'KEY' ? `${g.code.code.slice(0, 5)}-…` : g.code.code,
      redeemedAt: g.redemption.createdAt.toISOString(),
      redeemedBy,
    };
  }

  /** 사용자 id → 이름 (user_id에 외래 키가 없어 관계로 묶지 않고 따로 읽는다, 스키마 주석) */
  private async userNames(ids: bigint[]): Promise<Map<bigint, string>> {
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true },
    });
    return new Map(users.map((u) => [u.id, u.name]));
  }
}

/** 라이선스 행 → 기록 한 줄 */
function licenseHistoryView(
  l: AccountLicense & { code: RedeemCode | null },
  now: Date,
): LicenseHistoryView {
  let status: LicenseHistoryView['status'] = 'active';
  if (l.revokedAt) status = 'revoked';
  else if (l.endsAt <= now) status = 'ended';
  return {
    edition: l.edition,
    source: SOURCE_VIEW[l.source],
    startsAt: l.startsAt.toISOString(),
    endsAt: l.endsAt.toISOString(),
    revokedAt: l.revokedAt?.toISOString() ?? null,
    status,
    period: l.code ? periodOf(l.code) : null,
    code: l.code ? `${l.code.code.slice(0, 5)}-…` : null,
    note: l.note,
    createdAt: l.createdAt.toISOString(),
  };
}

/** 혜택마다 사람이 읽는 한 줄을 붙인다 */
function withLabels(list: Benefit[]): BenefitView[] {
  return list.map((b) => ({ ...b, label: benefitLabel(b) }));
}

/** 기간 혜택들의 끝 중 가장 늦은 것 (없으면 null). 화면은 "언제까지"를 한 줄로 보이므로 마지막 날을 준다 */
function latestEnd(ends: (Date | null)[]): Date | null {
  return ends.reduce<Date | null>((a, e) => (e && (!a || e > a) ? e : a), null);
}
