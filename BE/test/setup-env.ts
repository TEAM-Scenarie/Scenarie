// 각 e2e 테스트 파일이 실행되기 직전에 실행된다. (jest-e2e.json의 setupFiles)
// 앱(ConfigModule)은 이미 있는 process.env 값을 .env보다 우선하므로, 여기서 넣은 테스트용 값이 쓰인다.
import { loadDotEnv, testEnv } from './e2e-env';

loadDotEnv();
Object.assign(process.env, testEnv());
// e2e 테스트 파일은 여러 프로세스에서 동시에 실행되고, 모두 같은 테스트 Redis DB를 쓴다.
// 큐 이름 앞에 프로세스마다 다른 값을 붙여, 한 파일이 넣은 작업(계정 메일 등)을 다른 파일의 워커가 가져가지 않게 한다.
// (메일 내용은 각 테스트 파일이 자기 프로세스 안에서 모으므로, 다른 프로세스가 보내 버리면 받을 수 없다)
process.env.QUEUE_PREFIX = `test-${process.pid}`;
