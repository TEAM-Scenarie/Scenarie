// GET /ai-models  시안을 만들 때 고를 수 있는 AI 모델 (켜진 것). [권한] 로그인. 단가는 주지 않는다 (ai-model.service.ts 상단)
import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AiModelService, AiModelView } from './ai-model.service';

@ApiTags('ai-models')
@ApiBearerAuth()
@Controller('ai-models')
export class AiModelsController {
  constructor(private readonly models: AiModelService) {}

  @Get()
  list(): Promise<AiModelView[]> {
    return this.models.list();
  }
}
