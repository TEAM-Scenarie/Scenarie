// 견적서·AI 비용 API (quote.service.ts 상단에 규칙)
//   GET  /projects/:pid/quote        견적서 (팀: 초안 포함, 광고주: 보낸 것만, 없으면 data: null)
//   PUT  /projects/:pid/quote        저장 { title, items: [{ name, qty, unitPriceKrw }], note?, vatIncluded }  [팀]
//   POST /projects/:pid/quote/send   광고주에게 보내기 (다시 보내기도 같은 요청)  [팀]
//   GET  /projects/:pid/ai-cost      이 프로젝트의 AI 시안 비용 + 이번 달 계정 한도  [팀]
import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { ProjectAiCostView, QuoteService, QuoteView } from './quote.service';
import { SaveQuoteDto } from './quote.schema';

@ApiTags('quotes')
@ApiBearerAuth()
@Controller('projects/:pid')
export class QuotesController {
  constructor(private readonly quotes: QuoteService) {}

  @Get('quote')
  get(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<QuoteView | null> {
    return this.quotes.get(user.id, pid);
  }

  @Put('quote')
  save(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Body() dto: SaveQuoteDto,
  ): Promise<QuoteView> {
    return this.quotes.save(user.id, pid, dto);
  }

  @Post('quote/send')
  @HttpCode(HttpStatus.OK)
  send(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<QuoteView> {
    return this.quotes.send(user.id, pid);
  }

  @Get('ai-cost')
  aiCost(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<ProjectAiCostView> {
    return this.quotes.aiCost(user.id, pid);
  }
}
