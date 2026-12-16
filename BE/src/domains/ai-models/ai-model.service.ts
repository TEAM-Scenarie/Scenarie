// AI 이미지 모델 목록 (ai_models). 팀원이 시안을 만들 때 고르고, 운영자가 관리자 웹 '요금제'에서 정한다.
//
//   GET  /ai-models                 [로그인] 켜진 모델 (고르기 화면용). 단가는 주지 않는다: 단가는 MANAGER 이상에게만 보이는 값이라
//                                   예상 사용량(GET /projects/:pid/drafts/estimate?modelId=)이 권한에 맞춰 알려 준다
//   관리자: GET·POST·PATCH /api/ai-models (src/admin/admin-plans.controller.ts)
//
// [모델을 고르는 규칙]  pick
//   modelId를 보냈으면 켜진 모델이어야 한다 (꺼졌거나 없으면 400: 화면이 오래된 목록을 들고 있는 경우)
//   보내지 않았으면 켜진 기본 모델(is_default). 기본으로 정한 모델이 없으면 서버 기본(AI_IMAGE_MODEL, 요금제 단가, 배수 1)
//   → 운영자가 기본을 정하기 전에는 모델 목록을 쓰기 전과 같다 (모델을 하나 더했다고 고르지 않은 요청의 단가가 바뀌지 않게)
import { Injectable } from '@nestjs/common';
import { AiModel, Prisma } from '../../generated/prisma/client';
import { newPublicId } from '../../core/common/utils/crypto';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { unitPriceError } from '../usage/usage.service';
import { DEFAULT_CHOICE, ModelChoice } from './ai-model.rules';
import { AdminCreateAiModelDto, AdminUpdateAiModelDto } from './ai-model.schema';

/** 팀원에게 보이는 모델 (고르기 화면) */
export interface AiModelView {
  id: string;
  label: string;
  description: string | null;
  isDefault: boolean;
}

/** 관리자 화면의 모델 (공급사 모델 이름·단가·켜짐까지) */
export interface AdminAiModelView extends AiModelView {
  model: string;
  unitPriceKrw: number | null;
  listPriceKrw: number | null;
  enabled: boolean;
  sortOrder: number;
  updatedAt: string;
}

const ORDER = [
  { sortOrder: 'asc' },
  { id: 'asc' },
] as const satisfies Prisma.AiModelOrderByWithRelationInput[];

const view = (m: AiModel): AiModelView => ({
  id: m.publicId,
  label: m.label,
  description: m.description,
  isDefault: m.isDefault,
});
const adminView = (m: AiModel): AdminAiModelView => ({
  ...view(m),
  model: m.model,
  unitPriceKrw: m.unitPriceKrw === null ? null : Number(m.unitPriceKrw),
  listPriceKrw: m.listPriceKrw === null ? null : Number(m.listPriceKrw),
  enabled: m.enabled,
  sortOrder: m.sortOrder,
  updatedAt: m.updatedAt.toISOString(),
});
export const choiceOf = (m: AiModel): ModelChoice => ({
  model: m.model,
  label: m.label,
  // 모델 단가: 운영자가 정한 단가 → 없으면 기준 단가 → 둘 다 없으면 null(요금제 단가). 계정 계약 단가가 이보다 먼저인 건 ai-model.rules.ts
  unitPriceKrw:
    m.unitPriceKrw !== null
      ? Number(m.unitPriceKrw)
      : m.listPriceKrw !== null
        ? Number(m.listPriceKrw)
        : null,
});

/**
 * 모델은 장당 단가나 기준 단가 중 하나는 꼭 있어야 한다. 판(요금제)마다 단가가 없어져서, 둘 다 비면 그 모델은 계약 단가가 없는 계정에게
 * 서버 기본값(.env AI_IMAGE_UNIT_PRICE_KRW)으로 청구된다 — 운영자가 모르는 금액이 나가지 않게 저장할 때 막는다
 */
function requirePrice(unit: unknown, list: unknown): void {
  if (unit == null && list == null) {
    throw new AppException('VALIDATION_FAILED', '장당 단가나 기준 단가 중 하나는 적어 주세요.');
  }
}

@Injectable()
export class AiModelService {
  constructor(private readonly prisma: PrismaService) {}

  /** 켜진 모델 (기본 모델이 앞에 오지 않아도 화면은 isDefault로 미리 고른다) */
  async list(): Promise<AiModelView[]> {
    const rows = await this.prisma.aiModel.findMany({
      where: { enabled: true },
      orderBy: [...ORDER],
    });
    return rows.map(view);
  }

  /** 시안을 만들 때 쓸 모델 (파일 상단 [모델을 고르는 규칙]) */
  async pick(modelId: string | null | undefined): Promise<ModelChoice> {
    if (modelId) {
      const m = await this.prisma.aiModel.findUnique({ where: { publicId: modelId } });
      if (!m || !m.enabled) {
        throw new AppException(
          'VALIDATION_FAILED',
          '고를 수 없는 AI 모델이에요. 화면을 새로고침해 주세요.',
        );
      }
      return choiceOf(m);
    }
    const m = await this.prisma.aiModel.findFirst({ where: { enabled: true, isDefault: true } });
    return m ? choiceOf(m) : DEFAULT_CHOICE;
  }

  /**
   * 고쳐서 새로 만들기·예상 금액: 원래 버전의 '모델'은 이어 가되 단가·배수는 지금 목록 값을 쓴다.
   * 관리자가 단가를 정한 뒤 고쳐 만든 시안이 예전 단가(비어 있으면 0원)로 계속 잡히지 않게. 목록에 없거나 꺼졌으면 원래 값 그대로
   */
  async current(
    choice: ModelChoice,
    db: Pick<PrismaService, 'aiModel'> = this.prisma,
  ): Promise<ModelChoice> {
    if (!choice.model) return choice;
    const m = await db.aiModel.findFirst({ where: { model: choice.model, enabled: true } });
    return m ? choiceOf(m) : choice;
  }

  // ---------- 관리자 ----------

  async adminList(): Promise<AdminAiModelView[]> {
    return (await this.prisma.aiModel.findMany({ orderBy: [...ORDER] })).map(adminView);
  }

  async adminCreate(dto: AdminCreateAiModelDto): Promise<AdminAiModelView> {
    checkPrice(dto.unitPriceKrw);
    checkPrice(dto.listPriceKrw);
    requirePrice(dto.unitPriceKrw ?? null, dto.listPriceKrw ?? null);
    return this.saveDefault(dto.isDefault === true, async (tx) =>
      tx.aiModel.create({
        data: {
          publicId: newPublicId(),
          model: dto.model,
          label: dto.label,
          description: textOrNull(dto.description),
          unitPriceKrw: dto.unitPriceKrw ?? null,
          listPriceKrw: dto.listPriceKrw ?? null,
          enabled: dto.enabled ?? true,
          isDefault: dto.isDefault ?? false,
          sortOrder: dto.sortOrder ?? 0,
        },
      }),
    );
  }

  async adminUpdate(id: string, dto: AdminUpdateAiModelDto): Promise<AdminAiModelView> {
    checkPrice(dto.unitPriceKrw);
    checkPrice(dto.listPriceKrw);
    const found = await this.prisma.aiModel.findUnique({ where: { publicId: id } });
    if (!found) throw new AppException('NOT_FOUND', 'AI 모델을 찾을 수 없어요.');
    // 바꾼 뒤의 값으로 본다 (보내지 않은 칸은 지금 값)
    requirePrice(
      dto.unitPriceKrw === undefined ? found.unitPriceKrw : dto.unitPriceKrw,
      dto.listPriceKrw === undefined ? found.listPriceKrw : dto.listPriceKrw,
    );
    return this.saveDefault(dto.isDefault === true, async (tx) =>
      tx.aiModel.update({
        where: { id: found.id },
        data: {
          model: dto.model,
          label: dto.label,
          description: dto.description === undefined ? undefined : textOrNull(dto.description),
          unitPriceKrw: dto.unitPriceKrw === undefined ? undefined : dto.unitPriceKrw,
          listPriceKrw: dto.listPriceKrw === undefined ? undefined : dto.listPriceKrw,
          enabled: dto.enabled,
          isDefault: dto.isDefault,
          sortOrder: dto.sortOrder,
        },
      }),
    );
  }

  /**
   * 모델 지우기 (DELETE /api/ai-models/:id). 지운 모델의 지우기 전 값을 돌려준다 (감사 기록용).
   * [언제나 행을 지워도 되는 이유] 이미 만든 시안 버전은 만들 때의 모델 이름·이름표·단가를 draft_versions에 복사해 두고
   *   ai_models를 외래 키로 가리키지 않는다. 재시도는 그 복사본을 그대로 쓰고, 고쳐서 새로 만들기(current)는 목록에서 못 찾으면
   *   복사본으로 돌아간다. 그래서 '쓴 적 있는 모델은 숨김만' 같은 별도 상태(소프트 삭제)가 필요 없다.
   * 기본 모델은 지울 수 없다: 모델을 고르지 않은 요청이 갈 곳이 갑자기 서버 기본 모델(.env)로 바뀌어 운영자가 모르는 단가가 나간다.
   *   먼저 다른 모델을 기본으로 정하게 한다
   */
  async adminDelete(id: string): Promise<AdminAiModelView> {
    const found = await this.prisma.aiModel.findUnique({ where: { publicId: id } });
    if (!found) throw new AppException('NOT_FOUND', 'AI 모델을 찾을 수 없어요.');
    if (found.isDefault) {
      throw new AppException(
        'VALIDATION_FAILED',
        '기본 모델은 지울 수 없어요. 다른 모델을 기본으로 정한 뒤 지워 주세요.',
      );
    }
    await this.prisma.aiModel.delete({ where: { id: found.id } });
    return adminView(found);
  }

  /**
   * 저장 + 기본 모델은 하나만. 기본으로 정하면 같은 트랜잭션에서 다른 모델의 기본 표시를 끈다
   * (둘이 동시에 기본이 되면 고르지 않은 요청이 어느 모델로 갈지 순서에 기대게 된다). 모델 이름 중복은 400
   */
  private async saveDefault(
    makeDefault: boolean,
    write: (tx: Prisma.TransactionClient) => Promise<AiModel>,
  ): Promise<AdminAiModelView> {
    try {
      const saved = await this.prisma.$transaction(async (tx) => {
        const m = await write(tx);
        if (makeDefault) {
          await tx.aiModel.updateMany({
            where: { id: { not: m.id }, isDefault: true },
            data: { isDefault: false },
          });
        }
        return m;
      });
      return adminView(saved);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new AppException('VALIDATION_FAILED', '같은 공급사 모델 이름이 이미 있어요.');
      }
      throw e;
    }
  }
}

const textOrNull = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

function checkPrice(price: number | null | undefined) {
  const wrong = price === null || price === undefined ? null : unitPriceError(price);
  if (wrong) throw new AppException('VALIDATION_FAILED', wrong);
}
