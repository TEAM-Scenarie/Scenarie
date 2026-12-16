// 내 데이터 내보내기 (GET /me/export). 개인정보 처리방침의 "열람 요청"을 화면에서 바로 할 수 있게 한다.
//
// [ZIP 안의 파일]  모두 JSON (UTF-8, 들여쓰기 2칸). 시각은 ISO 8601, ID는 공개 ID(public_id)다.
//   profile.json     내 정보·연락처·동의 기록 (GET /me와 같은 값) + 설정(GET /me/preferences) + 연결된 소셜 계정
//   memberships.json 내가 속한 작업실과 역할 (지운 작업실도 deletedAt과 함께)
//   projects.json    담당자·광고주로 참여한 프로젝트의 기본 정보와 내 역할
//   comments.json    내가 쓴 시안 의견 (지운 의견도 deletedAt과 함께)
//   delivery-comments.json  내가 쓴 납품 회차 의견 (지운 의견도 deletedAt과 함께)
//   quotes.json             내가 마지막으로 저장했거나 보낸 견적서
//   activity.json    내가 한 일의 활동 기록
//   files.json       내가 올린 파일 목록. 파일 본문은 넣지 않는다 (납품 영상처럼 수백 MB일 수 있어서). 본문은 화면에서 내려받는다
//   billing.json     구독(카드는 카드사 이름만, 빌링키·구매자 키는 빼고)과 청구서
//   licenses.json    내 계정의 요금제 라이선스 기록
//   credits.json     크레딧 내역 (받은·쓴·조정)
//   usage.json       AI 시안 사용·청구 기록 (공급사 원가는 내부 값이라 뺀다)
//   invitations.json 내가 받은 초대 (보낸 초대는 받는 사람의 이메일이라 넣지 않는다, activity.json에 보낸 기록만 있다)
//   sessions.json    로그인된 기기 (기기·IP·시작·만료). 토큰은 넣지 않는다
//
// [흘려보내는 방법]  (감사 O4)
//   예전에는 17가지 기록을 한꺼번에 모두 읽어 JSON 문자열로 만든 뒤 ZIP으로 보냈다. 오래 쓴 계정은 활동 기록·의견만 수십만 행이 될 수
//   있어, 내보내기 한 번에 그 전부가 메모리에 같이 올라갔다(peak RSS). 지금은 계속 늘어나는 기록(활동·의견·파일·사용량·크레딧·초대·견적)을
//   id 순서로 EXPORT_BATCH 행씩 읽어, 읽은 만큼 JSON 조각으로 바꿔 바로 ZIP에 흘려보낸다 (사용량 CSV와 같은 키 기반 배치, usage-report.service.ts).
//   메모리에는 한 묶음만 있다. 기록을 자르지 않고 끝까지 다 담는다(완전한 열람 요청이라서).
//   사람 수만큼만 생기는 작은 기록(프로필·소속·프로젝트·구독·청구서·라이선스·세션)은 예전처럼 한 번에 읽는다.
//   나온 JSON은 예전과 글자까지 같다 (JSON.stringify(배열, null, 2)와 같은 들여쓰기로 이어 붙인다, data-export.service.spec.ts).
//   전체 크기를 미리 알 수 없어 Content-Length 없이(chunked) 보낸다 (zip.ts zipStreamUnsized).
//   중간에 DB 오류가 나면 받던 다운로드가 끊긴다 (잘못된 ZIP을 정상처럼 끝내지 않는다)
//
// [넣지 않는 것]  비밀번호 해시·토큰·세션 같은 보안 값, 다른 사람의 개인정보(다른 참여자 목록·이메일)
import { Injectable } from '@nestjs/common';
import { zipStreamUnsized } from '../../core/common/utils/zip';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { UserService } from './user.service';

/** 만들 ZIP: 파일 이름과 내용 스트림 (크기는 끝까지 만들어 봐야 안다) */
export interface DataExport {
  fileName: string;
  stream: AsyncGenerator<Buffer>;
}

@Injectable()
export class DataExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UserService,
  ) {}

  async build(userId: bigint): Promise<DataExport> {
    const db = this.prisma;
    // 작은 기록: 한 번에 (사람 수·달 수만큼만 늘어난다)
    const [
      profile,
      preferences,
      providers,
      memberships,
      projects,
      subscription,
      invoices,
      licenses,
      sessions,
    ] = await Promise.all([
      this.users.getMe(userId),
      this.users.getPreferences(userId),
      this.users.listProviders(userId),
      db.workspaceMember.findMany({
        where: { userId },
        include: { workspace: { select: { publicId: true, name: true, deletedAt: true } } },
        orderBy: { createdAt: 'asc' },
      }),
      db.projectMember.findMany({
        where: { userId },
        include: {
          project: {
            select: {
              publicId: true,
              title: true,
              clientName: true,
              status: true,
              dueDate: true,
              createdAt: true,
              archivedAt: true,
              deletedAt: true,
              workspace: { select: { publicId: true, name: true } },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
      db.subscription.findUnique({ where: { userId } }),
      db.invoice.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } }),
      db.accountLicense.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } }),
      db.refreshToken.findMany({
        where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    // 늘어나는 기록은 그 파일 차례가 오면 그때 id 순서로 나눠 읽는다 (jsonArray). 순서는 예전 createdAt 순과 같다(id가 만든 순서라서)
    const files: Record<string, () => AsyncIterable<Buffer>> = {
      // avatar는 data URL(몇 KB)이라 그대로 둔다. 작업실 아이콘은 내 데이터가 아니라 뺀다
      'profile.json': () =>
        whole({
          ...profile,
          workspaces: undefined, // memberships.json에 따로 (지운 작업실까지)
          preferences,
          providers,
        }),
      'memberships.json': () =>
        whole(
          memberships.map((m) => ({
            workspaceId: m.workspace.publicId,
            workspaceName: m.workspace.name,
            role: m.role,
            nickname: m.nickname,
            joinedAt: m.createdAt.toISOString(),
            workspaceDeletedAt: m.workspace.deletedAt?.toISOString() ?? null,
          })),
        ),
      'projects.json': () =>
        whole(
          projects.map(({ project: p, role, createdAt }) => ({
            projectId: p.publicId,
            title: p.title,
            clientName: p.clientName,
            status: p.status,
            dueDate: p.dueDate?.toISOString().slice(0, 10) ?? null,
            workspaceId: p.workspace.publicId,
            workspaceName: p.workspace.name,
            myRole: role,
            joinedAt: createdAt.toISOString(),
            createdAt: p.createdAt.toISOString(),
            archivedAt: p.archivedAt?.toISOString() ?? null,
            deletedAt: p.deletedAt?.toISOString() ?? null,
          })),
        ),
      'comments.json': () =>
        jsonArray(
          (id) =>
            db.draftComment.findMany({
              where: { authorId: userId, id },
              include: {
                draftVersion: {
                  select: {
                    publicId: true,
                    version: true,
                    draft: {
                      select: {
                        publicId: true,
                        title: true,
                        project: { select: { publicId: true } },
                      },
                    },
                  },
                },
              },
              ...PAGE,
            }),
          (c) => ({
            commentId: c.publicId,
            projectId: c.draftVersion.draft.project.publicId,
            draftId: c.draftVersion.draft.publicId,
            draftTitle: c.draftVersion.draft.title,
            versionId: c.draftVersion.publicId,
            version: c.draftVersion.version,
            imageIndex: c.imageIndex,
            body: c.body,
            createdAt: c.createdAt.toISOString(),
            deletedAt: c.deletedAt?.toISOString() ?? null,
          }),
        ),
      'delivery-comments.json': () =>
        jsonArray(
          (id) =>
            db.deliveryComment.findMany({
              where: { authorId: userId, id },
              include: {
                delivery: {
                  select: {
                    publicId: true,
                    round: true,
                    title: true,
                    project: { select: { publicId: true } },
                  },
                },
                file: { select: { publicId: true } },
              },
              ...PAGE,
            }),
          (c) => ({
            commentId: c.publicId,
            projectId: c.delivery.project.publicId,
            deliveryId: c.delivery.publicId,
            deliveryTitle: c.delivery.title,
            round: c.delivery.round,
            fileId: c.file?.publicId ?? null,
            body: c.body,
            createdAt: c.createdAt.toISOString(),
            deletedAt: c.deletedAt?.toISOString() ?? null,
          }),
        ),
      'quotes.json': () =>
        jsonArray(
          (id) =>
            db.projectQuote.findMany({
              where: { OR: [{ updatedById: userId }, { sentById: userId }], id },
              include: { project: { select: { publicId: true } } },
              ...PAGE,
            }),
          (q) => ({
            projectId: q.project.publicId,
            title: q.title,
            items: q.items,
            note: q.note,
            vatIncluded: q.vatIncluded,
            totalKrw: Number(q.totalKrw),
            sentAt: q.sentAt?.toISOString() ?? null,
            updatedAt: q.updatedAt.toISOString(),
          }),
        ),
      'activity.json': () =>
        jsonArray(
          (id) =>
            db.activityLog.findMany({
              where: { actorId: userId, id },
              include: {
                workspace: { select: { publicId: true } },
                project: { select: { publicId: true } },
              },
              ...PAGE,
            }),
          (a) => ({
            action: a.action,
            targetType: a.targetType,
            workspaceId: a.workspace.publicId,
            projectId: a.project?.publicId ?? null,
            payload: redactOthersEmail(a.payload, profile.email),
            createdAt: a.createdAt.toISOString(),
          }),
        ),
      'files.json': () =>
        jsonArray(
          (id) =>
            db.file.findMany({
              where: { uploadedById: userId, id },
              include: { project: { select: { publicId: true, title: true } } },
              ...PAGE,
            }),
          (f) => ({
            fileId: f.publicId,
            kind: f.kind,
            originalName: f.originalName,
            mimeType: f.mimeType,
            sizeBytes: Number(f.sizeBytes),
            projectId: f.project.publicId,
            projectTitle: f.project.title,
            createdAt: f.createdAt.toISOString(),
            deletedAt: f.deletedAt?.toISOString() ?? null,
          }),
        ),
      'billing.json': () =>
        whole({
          // 빌링키(암호문)·구매자 키는 결제 수단을 다시 쓰는 값이라 넣지 않는다. 카드사 이름만 남긴다
          subscription: subscription && {
            subscriptionId: subscription.publicId,
            edition: subscription.edition,
            status: subscription.status,
            priceKrw: subscription.priceKrw,
            cardCompany: subscription.cardCompany,
            currentPeriodStart: subscription.currentPeriodStart?.toISOString() ?? null,
            currentPeriodEnd: subscription.currentPeriodEnd?.toISOString() ?? null,
            cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
            canceledAt: subscription.canceledAt?.toISOString() ?? null,
            createdAt: subscription.createdAt.toISOString(),
          },
          invoices: invoices.map((i) => ({
            invoiceId: i.publicId,
            periodStart: i.periodStart.toISOString(),
            periodEnd: i.periodEnd.toISOString(),
            amountKrw: i.amountKrw,
            status: i.status,
            paidAt: i.paidAt?.toISOString() ?? null,
            refundedKrw: i.refundedKrw,
            refundedAt: i.refundedAt?.toISOString() ?? null,
            receiptUrl: i.receiptUrl,
            failureReason: i.failureReason,
          })),
        }),
      'licenses.json': () =>
        whole(
          licenses.map((l) => ({
            edition: l.edition,
            source: l.source,
            startsAt: l.startsAt.toISOString(),
            endsAt: l.endsAt.toISOString(),
            revokedAt: l.revokedAt?.toISOString() ?? null,
            createdAt: l.createdAt.toISOString(),
          })),
        ),
      'credits.json': () =>
        jsonArray(
          (id) => db.creditEntry.findMany({ where: { userId, id }, ...PAGE }),
          (c) => ({
            source: c.source,
            amountKrw: Number(c.amountKrw),
            balanceKrw: Number(c.balanceKrw),
            reason: c.reason,
            createdAt: c.createdAt.toISOString(),
          }),
        ),
      'usage.json': () =>
        jsonArray(
          (id) =>
            db.usageEntry.findMany({
              where: { userId, type: 'CONFIRM', id },
              include: { project: { select: { publicId: true } } },
              ...PAGE,
            }),
          (u) => ({
            projectId: u.project.publicId,
            images: u.quantity,
            freeImages: u.freeQuantity,
            unitPriceKrw: Number(u.unitPriceKrw),
            amountKrw: Number(u.amountKrw),
            creditKrw: Number(u.creditKrw),
            createdAt: u.createdAt.toISOString(),
          }),
        ),
      'invitations.json': () =>
        jsonArray(
          (id) =>
            db.invitation.findMany({
              where: { inviteeUserId: userId, id },
              include: {
                workspace: { select: { publicId: true, name: true } },
                project: { select: { publicId: true, title: true } },
              },
              ...PAGE,
            }),
          (i) => ({
            invitationId: i.publicId,
            type: i.type,
            role: i.role,
            status: i.status,
            workspaceId: i.workspace.publicId,
            workspaceName: i.workspace.name,
            projectId: i.project?.publicId ?? null,
            projectTitle: i.project?.title ?? null,
            createdAt: i.createdAt.toISOString(),
            acceptedAt: i.acceptedAt?.toISOString() ?? null,
          }),
        ),
      'sessions.json': () =>
        whole(
          sessions.map((r) => ({
            device: r.userAgent,
            ip: r.ip,
            startedAt: r.createdAt.toISOString(),
            expiresAt: r.expiresAt.toISOString(),
          })),
        ),
    };

    const now = new Date();
    return {
      fileName: `scenarie-export-${now.toISOString().slice(0, 10)}.zip`,
      stream: zipStreamUnsized(
        Object.entries(files).map(([name, open]) => ({ name, modifiedAt: now, open })),
      ),
    };
  }
}

/** 한 번에 읽는 행 수. 한 묶음의 JSON이 수백 KB 안이 되게 */
export const EXPORT_BATCH = 500;
/** 키 기반 배치의 공통 조건: id 순서로 EXPORT_BATCH개씩 */
const PAGE = { orderBy: { id: 'asc' }, take: EXPORT_BATCH } as const;

/** 작은 값 하나를 예전과 같은 모양(들여쓰기 2칸)으로 */
// eslint-disable-next-line @typescript-eslint/require-await -- zip 항목은 비동기 반복 가능한 값을 받는다
async function* whole(value: unknown): AsyncGenerator<Buffer> {
  yield Buffer.from(JSON.stringify(value, null, 2), 'utf8');
}

/**
 * id 순서로 나눠 읽으며 JSON 배열을 조금씩 만든다. read(id 조건)는 그 id보다 뒤의 행을 EXPORT_BATCH개까지 돌려준다.
 * 글자는 JSON.stringify(전체 배열, null, 2)와 같다: 빈 배열은 "[]", 아니면 "[\n" + 항목(한 단계 들여쓰기)을 ",\n"로 이어 + "\n]".
 * 항목 안 문자열의 줄바꿈은 \n으로 이스케이프되어 있어, 줄 앞에 공백 2칸을 붙이는 것만으로 한 단계 들여쓰기가 된다
 */
export async function* jsonArray<R extends { id: bigint }>(
  read: (id: { gt: bigint }) => Promise<R[]>,
  map: (row: R) => unknown,
): AsyncGenerator<Buffer> {
  let after = 0n;
  let first = true;
  for (;;) {
    const rows = await read({ gt: after });
    if (rows.length) {
      const text = rows
        .map((r) => '  ' + JSON.stringify(map(r), null, 2).replace(/\n/g, '\n  '))
        .join(',\n');
      yield Buffer.from((first ? '[\n' : ',\n') + text, 'utf8');
      first = false;
      after = rows[rows.length - 1].id;
    }
    if (rows.length < EXPORT_BATCH) break;
  }
  yield Buffer.from(first ? '[]' : '\n]', 'utf8');
}

/**
 * 활동 기록 payload의 다른 사람 이메일을 가린다 (null로 바꾼다).
 * 내가 보낸 초대(invitation.created·revoked)의 payload.email은 받는 사람, 곧 다른 사람의 주소라
 * 상단 [넣지 않는 것]에 따라 내보내지 않는다. 내가 받은 초대(accepted·declined)는 내 주소라 그대로 둔다.
 * 이메일 비교는 초대와 같이 문자열이 정확히 같은지로 한다 (user.service.ts anonymizeInvitationEmails와 같은 기준).
 * 칸은 지우지 않고 null로 남겨, 이메일 초대였다는 것(UID 초대는 uid 칸)은 그대로 보이게 한다.
 */
function redactOthersEmail(payload: unknown, ownEmail: string): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const p = payload as Record<string, unknown>;
  if (typeof p.email !== 'string' || p.email === ownEmail) return payload;
  return { ...p, email: null };
}
