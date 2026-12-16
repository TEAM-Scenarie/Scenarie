// 프로젝트 '문서'(PDF)에서 글을 뽑아 시안 프롬프트에 넣을 짧은 메모로 만든다.
//
// [왜]  안내서·브랜드 가이드 같은 PDF는 이미지 모델이 직접 받지 못한다 (사진만 /images/edits로 넘긴다, openai-image.generator.ts).
//   글만 뽑아 프롬프트에 붙이면, 글 모델(Qwen, AI_TEXT_MODEL)이 브리프와 함께 읽고 이미지 프롬프트로 정리한다.
// [얼마나]  최근 PDF 2개, 합쳐서 MAX_NOTES_LENGTH자까지. 프롬프트 전체 상한(draft-prompt.ts)이 넘치면 이 메모부터 줄인다.
// [실패]  못 읽는 PDF(암호·그림만 있는 스캔본·저장소에 없음)는 로그만 남기고 건너뛴다: 메모는 거드는 재료라 생성을 막지 않는다
import { Logger } from '@nestjs/common';
import { Readable } from 'node:stream';
import { getDocumentProxy } from 'unpdf';
import { Db } from '../../core/infra/prisma/prisma.service';
import { StorageService } from '../../core/infra/storage/storage.service';

const MAX_DOCUMENTS = 2;
export const MAX_NOTES_LENGTH = 1500;
// 파싱은 API 프로세스에서 돈다: 읽는 쪽수를 제한한다
const MAX_PAGES = 20;
const logger = new Logger('DocumentNotes');

const toBuffer = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks);
};

/** 공백을 한 칸으로 줄이고 max자에서 자른다 (이모지 반쪽이 남지 않게) */
export const squeeze = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : one.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
};

/** 프로젝트의 최근 PDF 문서 글 (없으면 빈 문자열) */
export async function documentNotes(
  db: Db,
  storage: StorageService,
  projectId: bigint,
): Promise<string> {
  const docs = await db.file.findMany({
    where: { projectId, kind: 'ETC', deletedAt: null, mimeType: 'application/pdf' },
    orderBy: { createdAt: 'desc' },
    take: MAX_DOCUMENTS,
    select: { publicId: true, storageKey: true, originalName: true },
  });
  const parts: string[] = [];
  for (const d of docs) {
    try {
      const buf = await toBuffer((await storage.read(d.storageKey)).stream);
      const pdf = await getDocumentProxy(new Uint8Array(buf));
      let text = '';
      for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES); n++) {
        const { items } = await (await pdf.getPage(n)).getTextContent();
        text += items.map((i) => ('str' in i ? i.str : '')).join(' ') + ' ';
        if (squeeze(text, MAX_NOTES_LENGTH).length >= MAX_NOTES_LENGTH) break;
      }
      const body = squeeze(text, MAX_NOTES_LENGTH);
      if (body) parts.push(`[${d.originalName}] ${body}`);
    } catch (e) {
      logger.warn(`문서 글을 읽지 못해 빼고 생성 file=${d.publicId}: ${String(e)}`);
    }
  }
  return squeeze(parts.join(' '), MAX_NOTES_LENGTH);
}
