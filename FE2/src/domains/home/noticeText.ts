// 홈 '공지' 탭에 쓰는 글자 다듬기 (React 없이 node --test로 확인한다)
/** 마크다운 본문 → 옆 칸에 쓸 첫 줄 글자 (기호·링크 주소·그림을 걷어 낸다) */
export function firstLine(md: string): string {
  const line = md
    .split('\n')
    .map((l) =>
      l
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // 그림
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 링크는 글자만
        .replace(/^\s*(#{1,6}|>|[-*+]|\d+\.)\s+/, '') // 줄 앞 기호
        .replace(/[*_`~]/g, '')
        .trim(),
    )
    .find((l) => l && !/^\|/.test(l));
  return line ?? '';
}

