// 브리프 조회·저장·비교·복원·광고주 확인 로직. (기능 명세 C-5)
//
// [버전 관리]
//   저장(PUT)할 때마다 기존 행을 고치지 않고 version을 1 올린 새 행을 만든다.
//   "최신 브리프" = 가장 큰 version. 과거 버전은 버전 목록·특정 버전 조회로 볼 수 있다.
//   복원(restore)도 과거 버전을 고치는 것이 아니라, 그 내용으로 새 버전을 하나 더 만드는 것이다.
//   → 기록이 지워지지 않고 "v5는 v2를 복원한 것"이 그대로 남는다.
//
// [광고주 확인(합의)]
//   광고주가 최신 버전에 "이 내용으로 진행해도 좋다"고 확인한다. 버전 행에 확인한 사람·시각을 남기고,
//   그 뒤 새 버전이 저장되면 새 버전은 확인 전 상태다 (행이 다르므로 자연히 그렇게 된다).
//   최신 버전만 확인할 수 있다: 이미 바뀐 과거 내용에 동의하는 것은 의미가 없고,
//   AI 시안도 항상 최신 브리프로 만들기 때문이다 (draft.service.ts latestBrief).
//
// [권한] (domains/workspaces/access.service.ts)
//   조회·비교: 참여자 (광고주 포함)   저장·복원: MANAGER·담당자   확인: 광고주(프로젝트 CLIENT)만
//
// [보관·종료된 프로젝트] 저장·복원·확인은 409 PROJECT_ARCHIVED·PROJECT_CLOSED, 조회·비교는 된다.
//
// [동시 편집 확인: baseVersion]  (저장·복원)
//   두 사람이 같은 버전(v3)을 열어 고치면, 나중에 저장한 사람이 먼저 저장한 내용을 모르고 덮어쓴다 (v4를 보지 못한 채 v5를 만듦).
//   버전은 쌓이므로 기록이 지워지지는 않지만, 나중 사람의 v5에는 v4의 변경이 빠진 채 최신이 되고 AI 시안도 그 내용으로 만든다.
//   그래서 편집을 시작할 때 불러온 버전(baseVersion)을 함께 받아, 저장하는 순간의 최신 버전과 다르면 409 BRIEF_NOT_LATEST로
//   알린다 (details: [{ latestVersion }]). 프론트는 최신을 다시 불러와 비교(diff)를 보여 주고 다시 저장하게 한다.
//   확인은 버전 번호를 정하는 같은 잠금(프로젝트 행) 안에서 하므로 동시에 저장해도 한쪽만 통과한다.
//   baseVersion을 생략하면 확인하지 않는다 (예전 클라이언트와 같은 동작). 프론트는 항상 보내야 한다.
//
// [동시 요청: 프로젝트 행 잠금]
//   저장·복원·확인은 모두 같은 트랜잭션 첫머리에서 프로젝트 행을 잠근다 (access.service.ts lockWritableProject).
//   그 함수는 프로젝트 행보다 워크스페이스 행(공유 잠금)을 먼저 잡아, 초대·멤버 변경과 잠금 순서를 맞춘다.
//   - 동시에 저장하면 한 번에 하나씩 처리되어 버전 번호가 겹치지 않는다.
//   - 확인과 새 버전 저장이 동시에 오면 둘 중 먼저 잠근 쪽이 먼저 끝난다. 저장이 먼저면 확인은 "최신이 아님"(409)으로,
//     확인이 먼저면 확인된 버전 뒤에 새 버전이 생긴다. 어느 쪽이든 "확인된 버전 = 확인할 때의 최신"이 지켜진다.
//   - 보관과의 순서도 이 잠금으로 정해진다 (그 사이 보관됐으면 409).
import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import {
  BRIEF_INCLUDE,
  BRIEF_SUMMARY_SELECT,
  BriefDiffView,
  BriefVersionSummary,
  BriefView,
  BriefWithAuthor,
  toBriefContent,
  toBriefVersionSummary,
  toBriefView,
} from './brief.model';
import {
  BriefDiffQuery,
  DeliverableDto,
  MAX_BRIEF_VERSION,
  RestoreBriefDto,
  SaveBriefDto,
} from './brief.schema';
import { BriefContent, diffBriefContent } from './brief-diff';
import { AccessService, ProjectAccess } from '../workspaces/access.service';
import { ActivityLogService } from '../activities/activity-log.service';

/**
 * 납품 항목 하나를 저장용 일반 객체로 바꾼다. DeliverableDto에 정의된 네 값(type·count·seconds·note)만 담는다.
 * 선택 값은 값이 있을 때만 키를 만든다 (JSON 컬럼에 "seconds": null 같은 키를 만들지 않는다. 응답도 값이 있는 것만 돌려준다)
 *
 * [빈 메모("")·null도 "없음"으로 저장하는 이유]
 *   "메모 없음"을 보내는 방법이 셋(키 생략, null, 공백뿐인 글자 → 잘라서 "")인데, 그대로 저장하면 같은 뜻의 항목이
 *   세 가지 모양으로 남는다. 버전 비교(brief-diff.ts)는 저장된 항목을 그대로 비교하므로, 메모를 생략한 버전과 ""를 보낸 버전이
 *   "항목 삭제 + 추가"로 나와 바뀐 것이 없는데 바뀐 것처럼 보인다. 영상 길이의 null도 같은 이유로 키를 만들지 않는다.
 *   저장할 때 한 모양(키 없음)으로 맞추면 비교·응답·AI 프롬프트가 모두 같은 값을 본다.
 */
export function toStoredDeliverable(d: DeliverableDto): DeliverableDto {
  const stored: DeliverableDto = { type: d.type, count: d.count };
  if (d.seconds !== undefined && d.seconds !== null) stored.seconds = d.seconds;
  // note는 DTO에서 이미 NFC 정규화·앞뒤 공백 제거를 거쳤다 (brief.schema.ts DeliverableDto)
  if (d.note) stored.note = d.note;
  return stored;
}

const briefVersionNotFound = (version: number) =>
  new AppException('NOT_FOUND', `브리프 ${version}번째 버전을 찾을 수 없어요.`);

@Injectable()
export class BriefService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly activity: ActivityLogService,
  ) {}

  /** 최신 브리프. 아직 한 번도 저장하지 않았으면 null (프론트는 빈 작성 폼을 보여준다) */
  async getLatest(userId: bigint, pid: string): Promise<BriefView | null> {
    const { project } = await this.access.requireProject(userId, pid, 'VIEW');
    const brief = await this.prisma.brief.findFirst({
      where: { projectId: project.id },
      orderBy: { version: 'desc' },
      include: BRIEF_INCLUDE,
    });
    return brief ? toBriefView(brief) : null;
  }

  /** 버전 목록 (최신 버전부터) */
  async listVersions(userId: bigint, pid: string): Promise<BriefVersionSummary[]> {
    const { project } = await this.access.requireProject(userId, pid, 'VIEW');
    const briefs = await this.prisma.brief.findMany({
      where: { projectId: project.id },
      orderBy: { version: 'desc' },
      // 목록에는 누가·언제·확인 여부만 나가므로 본문 열은 읽지 않는다 (brief.model.ts BRIEF_SUMMARY_SELECT)
      select: BRIEF_SUMMARY_SELECT,
    });
    return briefs.map(toBriefVersionSummary);
  }

  /** 특정 버전. 실패: 404 NOT_FOUND */
  async getVersion(userId: bigint, pid: string, version: number): Promise<BriefView> {
    const { project } = await this.access.requireProject(userId, pid, 'VIEW');
    return toBriefView(await this.findVersion(project.id, version));
  }

  /**
   * 두 버전 비교 (from → to). 최소 권한 참여자 (광고주 포함, 브리프 조회와 같은 범위)
   * 필드별 before/after, 배열 필드는 추가·삭제 항목까지. 규칙은 brief-diff.ts 상단 주석
   * 실패: 404 NOT_FOUND (둘 중 하나라도 없는 버전)
   */
  async diff(userId: bigint, pid: string, query: BriefDiffQuery): Promise<BriefDiffView> {
    const { project } = await this.access.requireProject(userId, pid, 'VIEW');
    // 두 버전을 한 쿼리로 읽는다. 없는 버전은 from부터 확인해, 둘 다 없을 때도 from의 404를 준다 (따로 읽던 때와 같은 순서)
    // (from·to는 BriefDiffQuery가 INT 범위로 검증했다)
    const rows = await this.prisma.brief.findMany({
      where: { projectId: project.id, version: { in: [query.from, query.to] } },
      include: BRIEF_INCLUDE,
    });
    const pick = (version: number) => {
      const b = rows.find((r) => r.version === version);
      if (!b) throw briefVersionNotFound(version);
      return b;
    };
    const from = pick(query.from);
    const to = pick(query.to);
    return {
      from: toBriefVersionSummary(from),
      to: toBriefVersionSummary(to),
      changes: diffBriefContent(toBriefContent(from), toBriefContent(to)),
    };
  }

  /**
   * 저장 = 새 버전 생성. 최소 권한 MANAGER·담당자
   * dto.baseVersion을 주면 최신 버전과 같은지 확인한다 (파일 상단 [동시 편집 확인: baseVersion])
   * 실패: 409 PROJECT_ARCHIVED · PROJECT_CLOSED, 409 BRIEF_NOT_LATEST (details: [{ latestVersion }])
   */
  async save(userId: bigint, pid: string, dto: SaveBriefDto): Promise<BriefView> {
    const access = await this.access.requireProject(userId, pid, 'EDIT', { write: true });
    const content: BriefContent = {
      productName: dto.productName,
      productFeatures: dto.productFeatures,
      purpose: dto.purpose,
      mood: dto.mood,
      color: dto.color,
      lighting: dto.lighting,
      composition: dto.composition,
      // DTO 클래스 인스턴스를 JSON 컬럼에 넣기 위해 일반 객체로 바꾼다.
      // 펼치기({ ...d })로 복사하지 않고 정해진 네 값만 골라 담는다: 검증을 통과한 항목에 다른 키가 섞여 있으면
      // (예: 나중에 검증 규칙이 바뀌어 모르는 키가 남는 경우) 그대로 JSON 컬럼에 저장되기 때문이다.
      // 보내지 않은 선택 값(seconds·note)은 키를 만들지 않는다 (toStoredDeliverable)
      deliverables: dto.deliverables.map(toStoredDeliverable),
      memo: dto.memo ?? null,
    };
    return toBriefView(
      await this.createVersion(userId, access, content, { baseVersion: dto.baseVersion }),
    );
  }

  /**
   * 과거 버전 복원: 그 버전의 내용으로 새 버전을 저장한다. 최소 권한 MANAGER·담당자 (저장과 같은 권한)
   * 활동 기록도 저장과 같은 brief.saved이고, payload.restoredFrom에 복원한 버전 번호가 들어간다.
   * 최신 버전을 다시 복원해도 저장과 마찬가지로 새 버전이 생긴다 (같은 내용을 다시 저장한 것과 같다).
   * 새 버전이라 광고주 확인은 다시 받아야 한다.
   * dto.baseVersion을 주면 최신 버전과 같은지 확인한다 (저장과 같은 규칙, 파일 상단 [동시 편집 확인: baseVersion])
   * 실패: 404 NOT_FOUND (없는 버전), 409 PROJECT_ARCHIVED · PROJECT_CLOSED, 409 BRIEF_NOT_LATEST
   */
  async restore(
    userId: bigint,
    pid: string,
    version: number,
    dto: RestoreBriefDto = {},
  ): Promise<BriefView> {
    const access = await this.access.requireProject(userId, pid, 'EDIT', { write: true });
    const { project } = access;
    // 과거 버전 행은 고치지 않으므로 트랜잭션 밖에서 읽어도 내용이 바뀌지 않는다
    const source = await this.findVersion(project.id, version);
    return toBriefView(
      await this.createVersion(userId, access, toBriefContent(source), {
        baseVersion: dto.baseVersion,
        extra: { restoredFrom: version },
      }),
    );
  }

  /**
   * 광고주의 브리프 확인(합의). 광고주(프로젝트 CLIENT)만, 최신 버전만.
   * 같은 버전을 다시 확인하면(다른 광고주 포함) 처음 확인한 기록을 그대로 두고 200 (멱등).
   * 활동 기록 brief.confirmed (광고주에게도 보임)
   * 실패: 403 FORBIDDEN (광고주가 아님), 404 NOT_FOUND (없는 버전),
   *       409 BRIEF_NOT_LATEST (details: [{ latestVersion }]), 409 PROJECT_ARCHIVED
   */
  async confirm(userId: bigint, pid: string, version: number): Promise<BriefView> {
    const access = await this.access.requireProject(userId, pid, 'VIEW');
    const { project, projectRole } = access;
    // 납품 수령 확인·시안 승인과 같은 기준: 프로젝트 CLIENT로 등록된 사람만 (delivery.service.ts requireClient)
    if (projectRole !== 'CLIENT') {
      throw new AppException('FORBIDDEN', '브리프 확인은 광고주만 할 수 있어요.');
    }
    const target = await this.findVersion(project.id, version);

    await this.prisma.$transaction(async (tx) => {
      // 저장·보관과 순서를 맞추려고 프로젝트 행부터 잠근다 (파일 상단 [동시 요청]).
      // 보관·종료됐으면 409이고, 문구는 광고주에게 맞춘다 (access를 넘김)
      await this.access.lockWritableProject(tx, project, access);
      const latest = await tx.brief.findFirst({
        where: { projectId: project.id },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      if (latest?.version !== version) {
        throw new AppException(
          'BRIEF_NOT_LATEST',
          `최신 브리프(${latest?.version}번째)만 확인할 수 있어요. 새 내용을 다시 읽어 주세요.`,
          [{ latestVersion: latest?.version ?? null }],
        );
      }
      // 아직 확인 전일 때만 기록한다 → 이미 확인된 버전이면 아무것도 바꾸지 않고(처음 확인한 사람·시각 유지) 성공으로 끝낸다
      const { count } = await tx.brief.updateMany({
        where: { id: target.id, confirmedAt: null },
        data: { confirmedById: userId, confirmedAt: new Date() },
      });
      if (count === 0) return;
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'brief.confirmed',
        targetType: 'brief',
        targetId: target.id,
        payload: { version },
      });
    });
    return toBriefView(await this.findVersion(project.id, version));
  }

  // ---------- 내부 함수 ----------

  /** 프로젝트의 version 번 브리프. 없으면 404 (INT 범위를 넘는 번호도 DB에 묻지 않고 404) */
  private async findVersion(projectId: bigint, version: number): Promise<BriefWithAuthor> {
    const brief =
      version >= 1 && version <= MAX_BRIEF_VERSION
        ? await this.prisma.brief.findUnique({
            where: { projectId_version: { projectId, version } },
            include: BRIEF_INCLUDE,
          })
        : null;
    if (!brief) throw briefVersionNotFound(version);
    return brief;
  }

  /**
   * 새 버전 행 + 활동 기록(brief.saved). 저장·복원이 같이 쓴다.
   * @param opts.baseVersion 편집을 시작할 때 본 버전 (undefined면 확인하지 않음, null이면 "브리프가 없었음")
   * @param opts.extra 활동 기록 payload에 더할 값 (복원이면 { restoredFrom })
   */
  private async createVersion(
    userId: bigint,
    access: ProjectAccess,
    content: BriefContent,
    opts: { baseVersion?: number | null; extra?: Record<string, number> } = {},
  ): Promise<BriefWithAuthor> {
    const { project } = access;
    const extra = opts.extra ?? {};
    return this.prisma.$transaction(async (tx) => {
      // [프로젝트 행을 잠그는 이유]
      //   두 사람이 동시에 저장하면 둘 다 "현재 최신 = 3"을 보고 version 4를 만들려다 충돌한다.
      //   프로젝트 행을 잠그면 두 번째 저장은 첫 번째가 끝날 때까지 기다렸다가 version 5가 된다.
      //   같은 잠금 안에서 보관 여부도 다시 본다 (그 사이 보관됐으면 409 PROJECT_ARCHIVED)
      await this.access.lockWritableProject(tx, project, access);
      const latest = await tx.brief.findFirst({
        where: { projectId: project.id },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      // 동시 편집 확인 (파일 상단 [동시 편집 확인: baseVersion]). 프로젝트 행을 잠근 뒤라 다른 저장과 순서가 정해진 최신 버전이다
      const latestVersion = latest?.version ?? null;
      if (opts.baseVersion !== undefined && opts.baseVersion !== latestVersion) {
        throw new AppException(
          'BRIEF_NOT_LATEST',
          latestVersion === null
            ? '불러온 브리프 버전이 없어요. 브리프를 다시 불러온 뒤 저장해 주세요.'
            : `다른 사람이 브리프를 먼저 저장했어요(최신 버전 ${latestVersion}). 최신 내용을 불러와 확인한 뒤 다시 저장해 주세요.`,
          [{ latestVersion }],
        );
      }
      const version = (latestVersion ?? 0) + 1;

      const b = await tx.brief.create({
        data: {
          projectId: project.id,
          version,
          productName: content.productName,
          productFeatures: content.productFeatures,
          purpose: content.purpose,
          mood: content.mood,
          color: content.color,
          lighting: content.lighting,
          composition: content.composition,
          deliverables: content.deliverables as unknown as Prisma.InputJsonValue,
          memo: content.memo,
          createdById: userId,
          // confirmedById·confirmedAt은 비워 둔다 → 새 버전은 광고주 확인 전
        },
        include: BRIEF_INCLUDE,
      });
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'brief.saved',
        targetType: 'brief',
        targetId: b.id,
        payload: { version, ...extra },
      });
      return b;
    });
  }
}
