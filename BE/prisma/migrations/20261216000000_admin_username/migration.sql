-- 관리자 로그인을 이메일에서 아이디(username)로 바꾼다. 이메일은 선택(연락용)으로 남긴다.
-- 기존 관리자의 아이디는 이메일 @ 앞부분에서 만든다: 소문자, 허용 문자(a-z 0-9 . _ -)만 남기고 32자로 자른다.
-- 4자보다 짧거나 다른 관리자와 겹치면 뒤에 id를 붙인다 (예: ab → ab-1). 출시 전이라 옛 이메일 로그인은 남기지 않는다.
ALTER TABLE `admin_users` ADD COLUMN `username` VARCHAR(32) NULL;

UPDATE `admin_users`
SET `username` = LEFT(REGEXP_REPLACE(LOWER(SUBSTRING_INDEX(`email`, '@', 1)), '[^a-z0-9._-]', ''), 32);

-- 너무 짧거나(4자 미만) 겹치는 아이디는 id를 붙여 유일하게 (id가 가장 작은 쪽은 그대로 둔다)
UPDATE `admin_users` a
JOIN (
  SELECT `id`, `username`,
         ROW_NUMBER() OVER (PARTITION BY `username` ORDER BY `id`) AS rn
  FROM `admin_users`
) d ON d.`id` = a.`id`
SET a.`username` = LEFT(CONCAT(COALESCE(NULLIF(a.`username`, ''), 'admin'), '-', a.`id`), 32)
WHERE d.rn > 1 OR CHAR_LENGTH(COALESCE(a.`username`, '')) < 4;

ALTER TABLE `admin_users` MODIFY `username` VARCHAR(32) NOT NULL;
CREATE UNIQUE INDEX `admin_users_username_key` ON `admin_users`(`username`);

ALTER TABLE `admin_users` MODIFY `email` VARCHAR(255) NULL;
