-- 칸을 만들기 전에 로그인한 관리자도 IP가 보이도록, 가장 최근 세션의 접속 주소로 채운다
UPDATE `admin_users` AS a
SET a.`last_login_ip` = (
  SELECT s.`ip` FROM `admin_sessions` AS s
  WHERE s.`admin_id` = a.`id` AND s.`ip` IS NOT NULL
  ORDER BY s.`created_at` DESC LIMIT 1
)
WHERE a.`last_login_ip` IS NULL;
