// 견적서: 제작팀이 광고주에게 보내는 견적 (프로젝트마다 하나, 판 기록 없음). 그리고 견적의 바탕이 되는 이 프로젝트의 AI 시안 비용.
//
// [누가 무엇을]
//   팀(MANAGER 이상·이 프로젝트 담당자, EDIT): 견적서 읽기·쓰기·보내기, AI 비용 보기
//   광고주(CLIENT): 보낸 견적서(sent_at 있음)만 읽기. 보내기 전 초안은 없는 것처럼 null (초안 금액이 미리 새지 않게)
//
// [보내기]
//   지금 저장된 내용을 광고주에게 보낸 것으로 찍는다(sent_at·sent_by). 고친 뒤 다시 보내면 sent_at이 새로 찍힌다 (판은 남기지 않는다).
//   보낼 때 활동 quote.sent를 남기고, 광고주에게도 보이는 활동이라 앱 알림이 간다 (activity-visibility.ts CLIENT_VISIBLE_ACTIONS).
//   보관·종료된 프로젝트에서는 쓰기·보내기를 막는다 (다른 쓰기와 같은 기준, lockWritableProject)
import { Injectable } from '@nestjs/common';
import { Prisma, ProjectQuote } from '../../generated/prisma/client';
import { currentKstMonth } from '../../core/common/utils/month';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { MonthlyQuota, WeeklyCredit } from '../usage/usage.model';
import { UsageService } from '../usage/usage.service';
import { AccessService } from '../workspaces/access.service';
import { QuoteItemInput, quoteTotals } from './quote.rules';
import { SaveQuoteDto } from './quote.schema';

export interface QuoteView {
  title: string;
  items: (QuoteItemInput & { amountKrw: number })[];
  note: string | null;
  vatIncluded: boolean;
  supplyKrw: number;
  vatKrw: number;
  totalKrw: number;
  updatedAt: string;
  sentAt: string | null;
}

/** 이 프로젝트의 AI 시안 비용 (GET /projects/:pid/ai-cost). 확정(CONFIRM)된 생성만 센다: 실패·취소는 청구되지 않았다 */
export interface ProjectAiCostView {
  images: number; // 확정 장수 (무료 포함)
  freeImages: number; // 그중 무료 혜택으로 덮은 장수
  // 금액·단가는 매니저 이상에게만 (담당자 MEMBER에게는 null: usage.service.ts unitPrices의 '단가를 볼 수 없는 담당자'와 같은 규칙)
  amountKrw: number | null; // 청구 금액 합
  creditKrw: number | null; // 그중 크레딧으로 낸 금액 합
  costKrw: number | null; // 실제 AI 원가 합 (공급사가 알려 준 값, 내부용). 매니저가 아니면 null
  versions: {
    draftId: string;
    draftTitle: string;
    versionId: string;
    version: number;
    createdAt: string;
    model: string | null; // 고른 모델의 보이는 이름 (모델 목록 없이 만든 버전은 null)
    images: number;
    unitPriceKrw: number | null; // 매니저가 아니면 null
    amountKrw: number | null; // 매니저가 아니면 null
    costKrw: number | null; // 이 버전의 실제 AI 원가 (공급사가 알려 주지 않았으면 null)
  }[];
  // 이번 달 계정 장수 현황 (청구 계정 = 지금 작업실 대표). 대표가 탈퇴 중 등으로 없으면 null
  quota: MonthlyQuota | null;
  creditBalanceKrw: number | null; // 대표 계정의 지금 크레딧 잔액 (대표가 없으면 null)
  weeklyCredit: WeeklyCredit | null; // 대표 계정의 이번 주 기본 제공 크레딧 (없으면 null)
}

const toView = (q: ProjectQuote): QuoteView => {
  const t = quoteTotals(q.items as unknown as QuoteItemInput[], q.vatIncluded);
  return {
    title: q.title,
    items: t.items,
    note: q.note,
    vatIncluded: q.vatIncluded,
    supplyKrw: t.supplyKrw,
    vatKrw: t.vatKrw,
    totalKrw: t.totalKrw,
    updatedAt: q.updatedAt.toISOString(),
    sentAt: q.sentAt?.toISOString() ?? null,
  };
};

@Injectable()
export class QuoteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly activity: ActivityLogService,
    private readonly usage: UsageService,
  ) {}

  /** GET /projects/:pid/quote  팀은 초안도, 광고주는 보낸 것만. 없으면 null */
  async get(userId: bigint, pid: string): Promise<QuoteView | null> {
    const a = await this.access.requireProject(userId, pid, 'VIEW');
    const q = await this.prisma.projectQuote.findUnique({ where: { projectId: a.project.id } });
    if (!q) return null;
    if (!a.canEdit && !q.sentAt) return null;
    return toView(q);
  }

  /** PUT /projects/:pid/quote  저장 (초안). 보낸 뒤 고쳐도 광고주는 다시 보낼 때까지 고친 내용을 본다 — 아래 [주의] */
  async save(userId: bigint, pid: string, dto: SaveQuoteDto): Promise<QuoteView> {
    const a = await this.access.requireProject(userId, pid, 'EDIT', { write: true });
    const items = dto.items.map((i) => ({
      name: i.name,
      qty: i.qty,
      unitPriceKrw: i.unitPriceKrw,
    }));
    const { totalKrw } = quoteTotals(items, dto.vatIncluded);
    const data = {
      title: dto.title,
      items: items as unknown as Prisma.InputJsonValue,
      note: dto.note || null,
      vatIncluded: dto.vatIncluded,
      totalKrw,
      updatedById: userId,
    };
    // [주의] 한 줄로 둔 견적서라, 보낸 뒤 저장하면 광고주 화면도 바로 새 내용이 된다(보낸 시각은 그대로).
    //   그래서 이미 보낸 견적서를 고치면 보낸 표시를 지워 광고주에게서 다시 숨기고, '다시 보내기'로만 알리게 한다
    const saved = await this.prisma.$transaction(async (tx) => {
      await this.access.lockWritableProject(tx, a.project, a);
      return tx.projectQuote.upsert({
        where: { projectId: a.project.id },
        create: { projectId: a.project.id, ...data },
        update: { ...data, sentAt: null, sentById: null },
      });
    });
    return toView(saved);
  }

  /** POST /projects/:pid/quote/send  광고주에게 보낸 것으로 찍는다. 실패: 409 QUOTE_EMPTY (저장된 견적서 없음) */
  async send(userId: bigint, pid: string): Promise<QuoteView> {
    const a = await this.access.requireProject(userId, pid, 'EDIT', { write: true });
    const sent = await this.prisma.$transaction(async (tx) => {
      await this.access.lockWritableProject(tx, a.project, a);
      const q = await tx.projectQuote.findUnique({ where: { projectId: a.project.id } });
      if (!q) throw new AppException('VALIDATION_FAILED', '먼저 견적서를 저장해 주세요.');
      const done = await tx.projectQuote.update({
        where: { id: q.id },
        data: { sentAt: new Date(), sentById: userId },
      });
      await this.activity.record(tx, {
        workspaceId: a.project.workspaceId,
        projectId: a.project.id,
        actorId: userId,
        action: 'quote.sent',
        targetType: 'project',
        targetId: a.project.id,
        payload: { title: done.title, totalKrw: Number(done.totalKrw) },
      });
      return done;
    });
    return toView(sent);
  }

  /** GET /projects/:pid/ai-cost  팀만 (금액은 광고주에게 보이지 않는다) */
  async aiCost(userId: bigint, pid: string): Promise<ProjectAiCostView> {
    const a = await this.access.requireProject(userId, pid, 'EDIT');
    const rows = await this.prisma.usageEntry.findMany({
      where: { projectId: a.project.id, type: 'CONFIRM' },
      orderBy: { createdAt: 'desc' },
      include: {
        generationJob: {
          select: {
            model: true, // 모델 목록 없이 만든 버전도 실제로 쓴 모델 이름은 보이게
            draftVersion: {
              select: {
                publicId: true,
                version: true,
                createdAt: true,
                modelLabel: true,
                draft: { select: { publicId: true, title: true } },
              },
            },
          },
        },
      },
    });
    const versions = rows.map((r) => {
      const v = r.generationJob.draftVersion;
      return {
        draftId: v.draft.publicId,
        draftTitle: v.draft.title,
        versionId: v.publicId,
        version: v.version,
        createdAt: v.createdAt.toISOString(),
        model: v.modelLabel ?? r.generationJob.model,
        images: r.quantity,
        unitPriceKrw: a.canManage ? Number(r.unitPriceKrw) : null,
        amountKrw: a.canManage ? Number(r.amountKrw) : null,
        // 공급사 원가는 매니저 이상에게만 (원가를 알면 마진이 드러난다. 관리자 화면도 재무·소유자만 본다)
        costKrw: !a.canManage || r.costKrw === null ? null : Number(r.costKrw),
      };
    });
    // 청구 계정은 지금 작업실 대표 (usage.service.ts [계정별 단가])
    const owner = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId: a.project.workspaceId, role: 'OWNER' },
      select: { userId: true },
    });
    let quota: MonthlyQuota | null = null;
    let creditBalanceKrw: number | null = null;
    let weeklyCredit: WeeklyCredit | null = null;
    // 대표 계정의 크레딧·사용량은 매니저 이상에게만: 담당자(MEMBER)로 지정된 외부 프리랜서에게 대표의 잔액을 보이지 않는다
    // (활동 기록의 '금액은 MANAGER 이상에게만'과 같은 규칙). 서로 상관없는 조회라 한 번에 보낸다
    if (owner && a.canManage) {
      const [weekly, user, q] = await Promise.all([
        this.usage.weeklyCreditOf(owner.userId),
        this.prisma.user.findUniqueOrThrow({
          where: { id: owner.userId },
          select: { creditKrw: true },
        }),
        this.usage.quota(this.prisma, owner.userId, currentKstMonth()),
      ]);
      weeklyCredit = weekly;
      creditBalanceKrw = user.creditKrw.toNumber();
      quota = q;
    }
    return {
      images: rows.reduce((s, r) => s + r.quantity, 0),
      freeImages: rows.reduce((s, r) => s + r.freeQuantity, 0),
      amountKrw: a.canManage ? rows.reduce((s, r) => s + Number(r.amountKrw), 0) : null,
      creditKrw: a.canManage ? rows.reduce((s, r) => s + Number(r.creditKrw), 0) : null,
      costKrw: a.canManage ? Math.round(versions.reduce((s, v) => s + (v.costKrw ?? 0), 0)) : null,
      versions,
      quota,
      creditBalanceKrw,
      weeklyCredit,
    };
  }
}
