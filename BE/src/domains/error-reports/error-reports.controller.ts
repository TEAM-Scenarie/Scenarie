// 화면 오류 수집 API: POST /api/v1/client-errors
// 조회 API는 두지 않는다. 운영자는 DB의 error_reports 표를 본다 (error-report.service.ts 상단 주석).
import { Body, Controller, HttpCode, HttpException, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { Public } from '../../core/common/decorators/public.decorator';
import { ClientErrorDto } from './error-report.schema';
import { ErrorReportService } from './error-report.service';

/** 오류 보고 하나의 최대 크기 (JSON 바이트). 스택 몇 KB면 충분하고, 큰 본문으로 DB를 채우는 요청을 막는다 */
export const CLIENT_ERROR_MAX_BYTES = 8 * 1024;

/**
 * 같은 IP에서 분당 30회. 화면이 오류를 되풀이해 던지는 버그(렌더마다 오류)가 나도 서버가 같이 바빠지지 않게 묶는다.
 * 같은 오류는 어차피 한 행으로 묶이므로 몇 번 빠져도 잃는 것이 없다.
 */
const CLIENT_ERROR_LIMIT = { default: { limit: 30, ttl: 60_000 } };

@ApiTags('client-errors')
@Controller('client-errors')
export class ErrorReportsController {
  constructor(private readonly reports: ErrorReportService) {}

  /**
   * 화면 오류 보고. 로그인 없이도 받는다 (로그인 화면·토큰 만료 중에 난 오류도 알아야 해서)
   * 성공 204 / 실패: 400 VALIDATION_FAILED (message 없음), 413 VALIDATION_FAILED (8KB 초과), 429
   */
  @Public()
  @Throttle(CLIENT_ERROR_LIMIT)
  @Post()
  @HttpCode(HttpStatus.NO_CONTENT)
  async report(@Body() dto: ClientErrorDto, @Req() req: Request): Promise<void> {
    if (Buffer.byteLength(JSON.stringify(dto), 'utf8') > CLIENT_ERROR_MAX_BYTES) {
      // 본문 크기 초과는 JSON 파서의 413과 같은 모양으로 돌려준다 (all-exceptions.filter.ts parserError)
      throw new HttpException(
        {
          code: 'VALIDATION_FAILED',
          message: '오류 보고는 8KB까지 보낼 수 있어요.',
          details: [],
        },
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }
    await this.reports.record({
      source: 'web',
      message: dto.message,
      stack: dto.stack,
      url: dto.url,
      release: dto.release,
      context: dto.context,
      userAgent: req.get('user-agent') ?? null,
    });
  }
}
