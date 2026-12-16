// 오래된 로그인 토큰(refresh_tokens)·메일 토큰(email_tokens) 기록의 주기 정리. (workers.module.ts에 등록, 워커와 같은 프로세스에서 돈다)
//
// [왜 필요한가]
//   refresh 토큰은 회전할 때마다 새 행이 생기고 옛 행은 폐기 표시만 된다. 메일 토큰도 새로 보낼 때 옛 행은 사용 표시만 된다.
//   지우는 곳이 없으면 행이 끝없이 쌓여, 세션 확인·기기 목록 같은 조회가 점점 느려지고
//   로그인한 기기의 IP·User-Agent가 기한 없이 남는다.
// [무엇을 지우나]  (자세한 기준은 각 함수 주석)
//   - refresh_tokens: 만료된 지 90일이 지난 행 (token.service.ts pruneHistory). 세션 시작 시각 계산에 쓰는 첫 행은 남긴다.
//   - email_tokens  : 만료된 지 7일이 지난 행 (auth.service.ts pruneEmailTokens)
//
// 몇 시간 늦어도 문제가 없는 정리라 자주 돌 필요가 없다. 서버가 꺼져 있던 동안 쌓인 것은 다시 켜진 뒤 처리된다.
// [서버가 여러 대여도 괜찮나?]
//   지우는 대상이 "기준 시각보다 오래된 행"이라 여러 곳에서 동시에 돌아도 같은 행을 두 번 지울 뿐 결과가 같다.
//   같은 프로세스 안에서는 앞 정리가 끝나기 전에 다음 정리를 시작하지 않는다 (running).
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { AuthService } from './auth.service';
import { TokenService } from './token.service';

// 정리 주기
const SWEEP_INTERVAL_MS = 6 * 60 * 60_000;
// 서버가 뜬 뒤 첫 정리까지 기다리는 시간. 개발 중처럼 자주 다시 켜도 한 번은 돌게 주기보다 짧게 둔다
const FIRST_SWEEP_DELAY_MS = 5 * 60_000;

@Injectable()
export class AuthTokenSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AuthTokenSweeper.name);
  private first?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly tokens: TokenService,
    private readonly auth: AuthService,
  ) {}

  onApplicationBootstrap(): void {
    this.first = setTimeout(() => void this.tick(), FIRST_SWEEP_DELAY_MS);
    this.timer = setInterval(() => void this.tick(), SWEEP_INTERVAL_MS);
    // 이 타이머 때문에 프로세스가 종료되지 못하는 일이 없게 한다
    this.first.unref();
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  /** 한 번 정리한다. 실패해도 로그만 남기고 다음 주기에 다시 한다 */
  async tick(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const refresh = await this.tokens.pruneHistory(now);
      const mail = await this.auth.pruneEmailTokens(now);
      if (refresh > 0 || mail > 0) {
        this.logger.log(`오래된 토큰 기록 정리: refresh ${refresh}건, 메일 ${mail}건`);
      }
    } catch (e) {
      this.logger.error(`오래된 토큰 기록 정리 실패: ${String(e)}`);
    } finally {
      this.running = false;
    }
  }
}
