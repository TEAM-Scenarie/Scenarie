-- 요금제 모델: 작업실을 만들면 자동 체험판, 판별 기본 한도·단가 표(plan_entitlements), 운영자 직접 켜기.
-- 더하기만 한다 (지우는 칸·표 없음). 코드 없이 생기는 라이선스(체험판·운영자 켜기)를 위해 code_id·redemption_id를 NULL 허용으로 바꾼다.
-- 외래 키(RESTRICT)는 그대로 둔다.

-- AlterTable
ALTER TABLE `workspace_licenses` ADD COLUMN `note` VARCHAR(500) NULL,
    ADD COLUMN `source` ENUM('TRIAL', 'KEY', 'ADMIN') NOT NULL DEFAULT 'KEY',
    MODIFY `code_id` BIGINT UNSIGNED NULL,
    MODIFY `redemption_id` BIGINT UNSIGNED NULL;

-- CreateTable
CREATE TABLE `plan_entitlements` (
    `edition` ENUM('FREE', 'TRIAL', 'PRO', 'ENTERPRISE') NOT NULL,
    `monthly_limit` INTEGER UNSIGNED NULL,
    `unit_price_krw` DECIMAL(10, 2) NULL,
    `updated_at` DATETIME(3) NULL,
    `updated_by` VARCHAR(100) NULL,

    PRIMARY KEY (`edition`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 판 네 줄을 모두 NULL(= 정하지 않음, 다음 단계 값을 따름)로 넣는다. 운영자가 관리자 화면 '요금제'에서 채우기 전에는
-- 한도·단가가 지금까지와 똑같다 (작업실 설정 ?? 서버 기본값). 숫자를 지어내 넣지 않는다.
INSERT INTO `plan_entitlements` (`edition`) VALUES ('FREE'), ('TRIAL'), ('PRO'), ('ENTERPRISE');

-- 체험판은 이제 작업실을 만들 때만 생긴다: 제품 키는 PRO·기업용만. 아직 쓸 수 있는 옛 체험판 키는 사용 중지한다
-- (지우지 않는다: 이미 등록한 기록·라이선스가 가리킨다). 이미 받은 체험판 라이선스는 그대로 둔다.
UPDATE `redeem_codes` SET `disabled_at` = CURRENT_TIMESTAMP(3)
  WHERE `kind` = 'KEY' AND `edition` = 'TRIAL' AND `disabled_at` IS NULL;

-- 이미 있는 작업실에는 체험판을 소급해 주지 않는다 (라이선스가 없는 작업실은 계속 무료 = 판 없음).
-- 운영자가 필요한 곳만 관리자 화면에서 직접 켠다.
