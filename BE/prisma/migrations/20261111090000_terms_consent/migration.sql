-- 약관·개인정보 수집·이용 동의 시각과 약관 판 (domains/auth/terms.ts)
-- 출시 전이라 기존 계정 이행은 하지 않는다 (개발 DB는 비운다). 기본값은 앱을 거치지 않고 넣는 행(테스트 준비 데이터)을 위한 것이다 (schema.prisma User.termsAgreedAt)
ALTER TABLE `users` ADD COLUMN `privacy_agreed_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD COLUMN `terms_agreed_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD COLUMN `terms_version` VARCHAR(20) NOT NULL DEFAULT '2026-11-11';
