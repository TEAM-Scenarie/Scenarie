import { CSV_BOM, csvCell, csvLine, USAGE_CSV_HEADER, usageCsvCells } from './usage-csv';
import { UsageEntryView } from './usage.model';

describe('csvCell (CSV 셀 표기)', () => {
  it('보통 글자·숫자는 그대로, null·undefined는 빈 칸', () => {
    expect(csvCell('캔들 촬영')).toBe('캔들 촬영');
    expect(csvCell(1500)).toBe('1500');
    expect(csvCell(0)).toBe('0');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
  });

  it('쉼표·따옴표·줄바꿈이 있으면 큰따옴표로 감싸고 안의 큰따옴표는 두 번 쓴다', () => {
    expect(csvCell('봄, 여름')).toBe('"봄, 여름"');
    expect(csvCell('"특가" 촬영')).toBe('"""특가"" 촬영"');
    expect(csvCell('첫 줄\n둘째 줄')).toBe('"첫 줄\n둘째 줄"');
    expect(csvCell('a\r\nb')).toBe('"a\r\nb"');
  });

  it.each(['=1+2', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1'])(
    "수식으로 해석될 수 있는 첫 글자(%j)로 시작하는 글자 셀은 앞에 '를 붙인다",
    (value) => {
      const cell = csvCell(value);
      // 감싼 따옴표를 벗긴 내용이 '로 시작해야 한다
      expect(cell.replace(/^"/, '').startsWith("'")).toBe(true);
    },
  );

  it('수식 방지와 따옴표 처리를 함께 적용한다', () => {
    expect(csvCell('=HYPERLINK("http://example.com","열기")')).toBe(
      '"\'=HYPERLINK(""http://example.com"",""열기"")"',
    );
  });

  it('숫자 셀은 수식 방지를 적용하지 않는다 (우리가 만든 값)', () => {
    expect(csvCell(-1)).toBe('-1');
  });

  it('글자 중간의 = + - @ 는 그대로 둔다', () => {
    expect(csvCell('A-1 컷')).toBe('A-1 컷');
    expect(csvCell('mail@example.com')).toBe('mail@example.com');
  });
});

describe('csvLine', () => {
  it('셀을 쉼표로 잇고 CRLF로 끝낸다', () => {
    expect(csvLine(['a', 1, null, 'b,c'])).toBe('a,1,,"b,c"\r\n');
  });
});

describe('usageCsvCells (원장 한 행)', () => {
  const entry = (type: UsageEntryView['type']): UsageEntryView => ({
    createdAt: '2026-10-05T05:03:22.120Z',
    type,
    quantity: 2,
    freeQuantity: 0,
    unitPriceKrw: 500,
    amountKrw: 1000,
    billedAmountKrw: type === 'CONFIRM' ? 1000 : 0,
    promptAmountKrw: 0,
    workspace: { id: '01WS', name: '봄 스튜디오' },
    project: { id: '01PROJECT', title: '=캔들 촬영' },
    draft: { id: '01DRAFT', title: '따뜻한 자연광' },
    draftVersion: { id: '01VERSION', version: 3 },
    generationJobId: '01JOB',
    requestedBy: { userId: '01USER', name: '김담당' },
  });

  it('머리글과 칸 수가 같고, 시각은 한국 시간으로 적는다', () => {
    const cells = usageCsvCells(entry('CONFIRM'));
    expect(cells).toHaveLength(USAGE_CSV_HEADER.length);
    expect(cells[0]).toBe('2026-10-05 14:03:22');
  });

  it('구분에 따라 예약·확정·반환 장수 칸 중 하나만 채운다', () => {
    expect(usageCsvCells(entry('RESERVE')).slice(1, 5)).toEqual(['예약', 2, null, null]);
    expect(usageCsvCells(entry('CONFIRM')).slice(1, 5)).toEqual(['확정', null, 2, null]);
    expect(usageCsvCells(entry('RELEASE')).slice(1, 5)).toEqual(['반환', null, null, 2]);
  });

  it('청구 금액 칸은 확정 행에만 적고 예약·반환 행은 비워, 열 합계가 청구 합계와 같다', () => {
    const col = USAGE_CSV_HEADER.indexOf('청구 금액(원)');
    expect(col).toBeGreaterThan(0);
    expect(USAGE_CSV_HEADER).not.toContain('금액(원)');
    const rows = (['RESERVE', 'CONFIRM', 'RELEASE'] as const).map((t) => usageCsvCells(entry(t)));
    expect(rows.map((r) => r[col])).toEqual([null, 1000, null]);
    const sum = rows.reduce((n, r) => n + (typeof r[col] === 'number' ? r[col] : 0), 0);
    expect(sum).toBe(1000); // 같은 작업의 예약·확정·반환 3행을 모두 더해도 확정 금액 한 번만
  });

  it('고객이 입력한 제목은 한 줄로 만들 때 수식 방지가 적용된다', () => {
    const line = csvLine(usageCsvCells(entry('CONFIRM')));
    expect(line).toContain(",'=캔들 촬영,");
    expect(line).toContain(',v3,');
  });

  it('BOM은 UTF-8 BOM 한 글자다', () => {
    expect(Buffer.from(CSV_BOM, 'utf8')).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  });
});
