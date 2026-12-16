-- MySQL 컨테이너를 "처음" 만들 때(데이터 볼륨이 비어 있을 때) 한 번만 실행되는 초기화 스크립트.
-- docker/compose.yml이 이 폴더를 /docker-entrypoint-initdb.d 에 연결한다.
--
-- 기본 DB(scenarie)와 사용자(scenarie)는 docker/compose.yml의 MYSQL_* 값으로 이미 만들어진다.
-- 여기서는 개발에 필요한 보조 DB 두 개를 더 만들고 같은 사용자에게 권한을 준다.
--   scenarie_shadow : prisma migrate dev가 마이그레이션을 검사할 때 쓰는 임시 DB
--   scenarie_test   : e2e 테스트 전용 DB (개발 DB에 테스트 데이터가 쌓이지 않게)
--
-- ※ .env에서 MYSQL_DATABASE·MYSQL_USER를 바꿨다면 아래 이름도 같이 바꾼다.
-- ※ 이미 만들어진 볼륨에는 다시 실행되지 않는다. 새로 적용하려면 npm run db:down -- -v 로 볼륨을 지운 뒤 다시 띄운다.
CREATE DATABASE IF NOT EXISTS `scenarie_shadow`;
CREATE DATABASE IF NOT EXISTS `scenarie_test`;
GRANT ALL PRIVILEGES ON `scenarie_shadow`.* TO 'scenarie'@'%';
GRANT ALL PRIVILEGES ON `scenarie_test`.* TO 'scenarie'@'%';

-- e2e 동시 요청 테스트가 "보낸 요청이 테스트 트랜잭션의 잠금을 실제로 기다리는지" 확인할 때 읽는 잠금 대기 정보 (test/lock-wait.ts).
-- 읽기 전용이고, 이 권한이 없으면 테스트는 정해진 시간만 기다리는 예전 방식으로 돌아간다 (겹침을 확인하지 못함).
-- data_locks는 "앞선 요청(테스트 트랜잭션)의 트랜잭션 번호"를 알아내는 데 쓴다. 커밋 전 INSERT에 걸린 대기는
-- 막는 쪽 스레드 번호가 기다리는 쪽으로 기록되므로, 트랜잭션 번호로 골라야 빠짐없이 센다.
GRANT SELECT ON `performance_schema`.`data_lock_waits` TO 'scenarie'@'%';
GRANT SELECT ON `performance_schema`.`data_locks` TO 'scenarie'@'%';
