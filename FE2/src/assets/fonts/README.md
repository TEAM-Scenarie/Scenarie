# 담아 둔 글꼴

| 파일 | 글꼴 | 라이선스 |
| --- | --- | --- |
| `NanumSquareRoundEB.woff2` (원본, 화면에서는 쓰지 않음), `NanumSquareRoundEB-ui.woff2`, `NanumSquareRoundEB-ext.woff2` (원본에서 글자를 골라 만든 조각) | 나눔스퀘어라운드 v1.11 (네이버), [innks/NanumSquareRound](https://github.com/innks/NanumSquareRound) 커밋 `1c6bf0e` | SIL Open Font License 1.1 — 재배포·수정 가능, 글꼴만 따로 팔 수 없음. 전문: https://openfontlicense.org |

Pretendard(`pretendard`)와 Geist Mono(`@fontsource/geist-mono`)는 npm 패키지로 받는다 (둘 다 SIL OFL 1.1, 라이선스는 각 패키지 안).

## 제목 글꼴 조각 (app.css의 @font-face 두 개)

제목(h1~h3)에만 쓰는 EB를 한글 전체(240KB)로 받지 않게 두 조각으로 나눴다 (FE2 #2).

- `-ui`: `src`의 화면 문구(주석 제외 .ts·.tsx)에 쓰인 KS X 1001 한글 + 라틴·한글 자모·자주 쓰는 문장부호
- `-ext`: 그 밖의 KS X 1001 완성형 한글 (사용자가 쓴 프로젝트 이름 등에서만 받는다)

화면 문구가 많이 바뀌면 다시 만든다: `pip install fonttools brotli` 후 글자 목록을 뽑아
`python -m fontTools.subset NanumSquareRoundEB.woff2 --unicodes-file=<목록> --flavor=woff2 --layout-features='*' --output-file=NanumSquareRoundEB-ui.woff2`
(‑ext도 같은 방법). app.css의 두 `unicode-range`도 새 목록으로 바꾼다. 다시 만들지 않아도 깨지지는 않는다: 새 글자는 `-ext`에서 받는다.
