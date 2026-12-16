-- 사이트 공지를 홈 [최근 알림 | 공지]의 '공지' 탭에만 둘 수 있게 보이는 곳에 HOME_TAB을 더한다
ALTER TABLE `site_notices` MODIFY `display` ENUM('BANNER', 'POPUP', 'BOTH', 'HOME_TAB') NOT NULL DEFAULT 'BANNER';
