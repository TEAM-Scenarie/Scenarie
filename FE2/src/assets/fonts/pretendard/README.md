# Pretendard (가변, dynamic subset) — 고친 사본

원본: npm `pretendard` 1.3.9 `dist/web/variable/` (Copyright © 2023 Kil Hyung-jin, SIL Open Font License 1.1, 예약 글꼴 이름 없음)

고친 점: 각 woff2의 `name` 표에 같은 (platform, encoding, language, nameID) 기록이 두 번씩 들어 있어
Firefox가 `name records are not sorted` 경고를 콘솔에 띄웠다. 중복 기록만 지웠고 글리프·메트릭은 그대로다.
다시 만들기: 패키지를 올린 뒤 같은 스크립트(중복 name 기록 제거 → woff2 저장)를 돌린다.
라이선스 전문: https://openfontlicense.org (OFL 1.1) — 글꼴 단독 판매 금지, 수정·재배포 가능.
