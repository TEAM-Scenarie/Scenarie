// 가짜 AI 이미지 생성기 (AI_PROVIDER=mock, 기본값).
//
// 실제 AI 대신 브리프의 색감 키워드로 배경을 칠하고 제품명·버전을 적은 이미지를 만든다.
// 키·비용 없이 시안 생성 → 검토 → 승인 전체 흐름을 개발·테스트하기 위한 것이다.
//
// [테스트용 장치]
//   - AI_MOCK_DELAY_MS 만큼 기다렸다가 돌려준다 (생성 중 상태 표시를 확인하려고)
//   - 프롬프트에 "[mock-fail]"이 있으면 재시도 가능한 오류, "[mock-reject]"면 재시도 불가 오류를 낸다
//
// 글자는 영문만 쓴다: 서버의 이미지 라이브러리(sharp)가 한글 글꼴을 갖고 있지 않을 수 있어서.
import sharp from 'sharp';
import {
  GenerateImagesInput,
  GenerateImagesResult,
  ImageGenerationError,
  ImageGenerator,
} from './image-generator';

// 자주 쓰는 색감 키워드 → 색. 없는 키워드는 글자로 색을 정한다 (같은 키워드는 항상 같은 색)
const COLOR_WORDS: Record<string, string> = {
  베이지: '#e8dcc4',
  우드톤: '#a47551',
  우드: '#a47551',
  화이트: '#f5f5f2',
  흰색: '#f5f5f2',
  블랙: '#222222',
  검정: '#222222',
  그레이: '#9aa0a6',
  회색: '#9aa0a6',
  핑크: '#f4b6c2',
  레드: '#d64545',
  빨강: '#d64545',
  오렌지: '#f39c4a',
  옐로우: '#f6d365',
  노랑: '#f6d365',
  그린: '#7fb77e',
  초록: '#7fb77e',
  민트: '#a8e6cf',
  블루: '#5b8def',
  파랑: '#5b8def',
  네이비: '#2c3e70',
  퍼플: '#9b7fd1',
  보라: '#9b7fd1',
  골드: '#d4af37',
  실버: '#c0c0c0',
};

const colorOf = (word: string): string => {
  const known = COLOR_WORDS[word.replace(/\s/g, '')];
  if (known) return known;
  let hash = 0;
  for (const ch of word) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360}, 45%, 70%)`;
};

const escapeXml = (s: string) =>
  s.replace(
    /[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!,
  );

export class MockImageGenerator implements ImageGenerator {
  readonly provider = 'mock';

  constructor(private readonly delayMs: number) {}

  async generate(input: GenerateImagesInput): Promise<GenerateImagesResult> {
    await new Promise((r) => setTimeout(r, this.delayMs));
    if (input.prompt.includes('[mock-fail]')) {
      throw new ImageGenerationError('MOCK_FAILURE', 'mock: 일부러 낸 일시 오류', true);
    }
    if (input.prompt.includes('[mock-reject]')) {
      throw new ImageGenerationError('MOCK_REJECTED', 'mock: 일부러 낸 거부 오류', false);
    }

    const [width, height] = input.size.split('x').map(Number);
    const palette = input.hints.colors.length ? input.hints.colors.map(colorOf) : ['#dfe3ea'];
    const images = await Promise.all(
      Array.from({ length: input.count }, (_, i) => this.draw(width, height, palette, i, input)),
    );
    return { images, model: 'mock-v1', usage: { images: input.count }, costKrw: 0 };
  }

  private draw(
    width: number,
    height: number,
    palette: string[],
    index: number,
    input: GenerateImagesInput,
  ): Promise<Buffer> {
    // 이미지마다 팔레트 시작 색을 바꿔서 서로 다르게 보이게 한다
    const c1 = palette[index % palette.length];
    const c2 = palette[(index + 1) % palette.length];
    const swatches = palette
      .map(
        (c, i) =>
          `<rect x="${60 + i * 70}" y="${height - 130}" width="56" height="56" rx="8" fill="${c}" stroke="#0003"/>`,
      )
      .join('');
    const svg = `
      <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
        <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/>
        </linearGradient></defs>
        <rect width="100%" height="100%" fill="url(#g)"/>
        <rect x="${width * 0.3}" y="${height * 0.28}" width="${width * 0.4}" height="${height * 0.4}" rx="24" fill="#ffffff55" stroke="#0002"/>
        <text x="60" y="110" font-family="sans-serif" font-size="56" font-weight="700" fill="#1d2330">MOCK DRAFT</text>
        <text x="60" y="170" font-family="sans-serif" font-size="32" fill="#1d2330">${escapeXml(input.hints.label)} - ${index + 1}/${input.count}</text>
        ${swatches}
      </svg>`;
    return sharp(Buffer.from(svg)).png().toBuffer();
  }
}
