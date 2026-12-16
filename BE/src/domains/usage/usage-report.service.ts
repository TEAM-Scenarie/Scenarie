// AI 사용량 원장 상세 내역과 CSV 내보내기. (청구 근거 확인·정산 문의 대응용)
//
//   GET /me/usage/entries?month=&page=&size=  내 계정(대표인 작업실 전부)의 원장 행을 최신부터 페이지 단위로
//   GET /me/usage/entries.csv?month=           한 달치 전체를 CSV로 (시간 순)
//   권한: 계정 주인 본인 (요금제·청구는 계정 단위, 월별 합계 GET /me/usage 와 같다)
//
// [무엇을 보여주나]
//   원장 행 그대로: 시각, 구분(예약·확정·반환), 장수, 예약 시점 단가, 금액, 프로젝트, 시안 버전, 요청자.
//   금액은 두 가지다: amountKrw(행의 장수 × 단가, 예약·반환 행에도 있음)와 billedAmountKrw(청구 금액, 확정 행만).
//   CSV는 청구 금액만 적는다 (usage-csv.ts [금액 열은 청구 금액만]). 합계를 낼 때 행의 금액을 모두 더하면 청구액의 2배 이상이 된다.
//   공급사 원가(cost_krw)는 내부 정보라 넣지 않는다 (usage.model.ts 상단).
//   삭제된 프로젝트의 행도 보여준다: 이미 확정된 사용량은 청구 대상이라 합계(usage.service.ts summary)와 맞아야 한다.
//
// [월 기준]  행이 기록된 시각(한국 시간)으로 자른다. 월말에 예약하고 다음 달에 확정된 작업은
//   예약 행은 이번 달, 확정 행은 다음 달에 나온다. 월별 합계(확정 행 기준)와 같은 기준이다.
//
// [CSV를 한 번에 만들지 않고 흘려보내는 이유]
//   한 달치 행 수는 워크스페이스마다 다르고 상한을 정하기 어렵다. 전부 메모리에 올려 문자열로 만들면
//   큰 워크스페이스에서 서버 메모리를 많이 쓴다. 그래서 id 순으로 1000행씩 읽어 바로 응답에 써 보낸다.
//   읽기 시작할 때의 마지막 id까지만 읽는다: 내보내는 도중에 새로 생긴 행(생성 진행)이 섞여 파일마다 끝이 달라지지 않게.
//   권한·월 형식 확인은 첫 바이트를 보내기 전에 끝낸다 → 오류는 평소처럼 JSON 오류 응답으로 나간다.
//   중간에 DB 오류가 나면 응답이 끝맺음 없이 끊겨(청크 전송 중단) 받는 쪽은 실패로 알 수 있다 (잘린 파일을 정상으로 받지 않는다).
//   Nest의 기본 처리(StreamableFile handleError)는 머리글을 보낸 뒤의 오류에 res.end()로 응답을 "정상 종료"하고
//   로그도 남기지 않는다. 그러면 머리글만 있거나 일부 행만 담긴 파일이 200 완료로 저장된다.
//   그래서 오류 처리기를 바꿔 연결을 끊고(res.destroy) 서버 로그에 원인을 남긴다 (csv()의 setErrorHandler).
import { Injectable, Logger, StreamableFile } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { Response } from 'express';
import { Readable } from 'node:stream';
import { Paginated } from '../../core/common/response.interceptor';
import { toSkipTake } from '../../core/common/pagination.schema';
import { currentKstMonth, kstMonthRange } from '../../core/common/utils/month';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { CSV_BOM, csvLine, USAGE_CSV_HEADER, usageCsvCells } from './usage-csv';
import { UsageEntryView } from './usage.model';
import { UsageEntriesQuery } from './usage.schema';

// CSV를 만들 때 한 번에 읽는 행 수
const CSV_BATCH = 1000;

const ENTRY_INCLUDE = {
  workspace: { select: { publicId: true, name: true } },
  project: { select: { publicId: true, title: true } },
  generationJob: {
    select: {
      publicId: true,
      requestedBy: { select: { publicId: true, name: true } },
      draftVersion: {
        select: {
          publicId: true,
          version: true,
          draft: { select: { publicId: true, title: true } },
        },
      },
    },
  },
} satisfies Prisma.UsageEntryInclude;

type EntryRow = Prisma.UsageEntryGetPayload<{ include: typeof ENTRY_INCLUDE }>;

const toEntryView = (e: EntryRow): UsageEntryView => ({
  createdAt: e.createdAt.toISOString(),
  type: e.type,
  quantity: e.quantity,
  freeQuantity: e.freeQuantity,
  unitPriceKrw: Number(e.unitPriceKrw),
  amountKrw: Number(e.amountKrw),
  // 확정 행만 청구 금액. 크레딧으로 이미 낸 몫은 빼야 이중 청구가 안 된다 (usage.model.ts UsageEntryView.billedAmountKrw)
  billedAmountKrw: e.type === 'CONFIRM' ? e.amountKrw.sub(e.creditKrw).toNumber() : 0,
  promptAmountKrw: Number(e.promptAmountKrw),
  workspace: { id: e.workspace.publicId, name: e.workspace.name },
  project: { id: e.project.publicId, title: e.project.title },
  draft: {
    id: e.generationJob.draftVersion.draft.publicId,
    title: e.generationJob.draftVersion.draft.title,
  },
  draftVersion: {
    id: e.generationJob.draftVersion.publicId,
    version: e.generationJob.draftVersion.version,
  },
  generationJobId: e.generationJob.publicId,
  requestedBy: {
    userId: e.generationJob.requestedBy.publicId,
    name: e.generationJob.requestedBy.name,
  },
});

@Injectable()
export class UsageReportService {
  private readonly logger = new Logger(UsageReportService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * 내 계정의 원장 상세 내역 (최신부터). month를 생략하면 이번 달 (한국 시간)
   * 실패: 400 VALIDATION_FAILED (month 형식)
   */
  async entries(userId: bigint, query: UsageEntriesQuery): Promise<Paginated<UsageEntryView>> {
    const where = this.monthWhere(userId, query.month);
    // 같은 시각에 기록된 행(정산의 확정·반환)이 페이지 사이에서 섞이지 않게 id로 한 번 더 정렬한다
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.usageEntry.count({ where }),
      this.prisma.usageEntry.findMany({
        where,
        include: ENTRY_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...toSkipTake(query),
      }),
    ]);
    return { items: rows.map(toEntryView), page: query.page, size: query.size, total };
  }

  /**
   * 내 계정의 한 달치 원장 CSV (시간 순, UTF-8 BOM, 수식 실행 방지)
   * 실패(본문을 보내기 전에 판단): 400
   * StreamableFile을 돌려주므로 공통 응답 인터셉터가 { data } 로 감싸지 않는다 (core/common/response.interceptor.ts)
   */
  async csv(userId: bigint, month?: string): Promise<StreamableFile> {
    const target = month ?? currentKstMonth();
    const where = this.monthWhere(userId, target);
    const last = await this.prisma.usageEntry.aggregate({ where, _max: { id: true } });
    const maxId = last._max.id;

    const prisma = this.prisma;
    async function* lines(): AsyncGenerator<string> {
      yield CSV_BOM + csvLine(USAGE_CSV_HEADER);
      if (maxId === null) return; // 그 달의 행이 없으면 머리글만
      let cursor = 0n;
      for (;;) {
        const batch = await prisma.usageEntry.findMany({
          where: { ...where, id: { gt: cursor, lte: maxId } },
          include: ENTRY_INCLUDE,
          orderBy: { id: 'asc' },
          take: CSV_BATCH,
        });
        if (batch.length === 0) return;
        yield batch.map((e) => csvLine(usageCsvCells(toEntryView(e)))).join('');
        cursor = batch[batch.length - 1].id;
      }
    }

    const file = new StreamableFile(Readable.from(lines()), {
      type: 'text/csv; charset=utf-8',
      // 파일 이름은 영문·숫자만 (워크스페이스 이름 같은 한글·특수문자를 헤더에 넣지 않는다)
      disposition: `attachment; filename="scenarie-usage-${target}.csv"`,
    });
    // 행을 읽는 도중(DB 연결 끊김·시간 초과 등)의 오류 처리. 기본 처리기 대신 쓰는 이유는 파일 상단 주석
    file.setErrorHandler((err, handlerRes) => {
      const res = handlerRes as unknown as Response;
      // 오류 원문(쿼리·DB 정보가 섞일 수 있음)은 서버 로그에만 남긴다
      this.logger.error(
        `사용량 CSV 내보내기 실패 user=${userId} month=${target}: ${err.message}`,
        err.stack,
      );
      if (res.destroyed) return;
      if (res.headersSent) {
        // 이미 200과 일부 내용을 보냈다 → 청크 전송을 끝맺지 않고 연결을 끊어 받는 쪽이 실패로 알게 한다
        // (오류 객체를 넘기지 않는다: 넘기면 응답 쪽 'error'로 같은 오류가 한 번 더 로그에 남는다)
        res.destroy();
        return;
      }
      // 아직 아무것도 보내지 않았다 → 다른 API와 같은 JSON 오류 응답 (CSV용으로 붙인 헤더는 뗀다)
      res.removeHeader('Content-Disposition');
      res.status(500).json({
        error: {
          code: 'INTERNAL_ERROR',
          message: '서버에 문제가 생겼어요. 잠시 뒤 다시 해 주세요.',
          details: [],
        },
      });
    });
    return file;
  }

  /** 계정의 한 달(한국 시간) 원장 행 조건. (user_id, created_at) 인덱스를 쓴다 */
  private monthWhere(userId: bigint, month?: string): Prisma.UsageEntryWhereInput {
    const { start, end } = kstMonthRange(month ?? currentKstMonth());
    return { userId, createdAt: { gte: start, lt: end } };
  }
}
