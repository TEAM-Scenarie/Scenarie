// 관리자 운영 도구: 긴급 설정(운영 스위치)·사이트 공지. 관리자 서버에만 등록된다 (admin.module.ts)
//
//   GET    /api/emergency                  운영 스위치 세 개 (지금 값·바꾼 사람·때). 모든 역할이 본다 (개요 머리 표시)
//   PUT    /api/emergency/:key   { on }    켜기·끄기. 소유자만 (@Roles 없음 = OWNER만, admin-policy.ts)
//   GET    /api/notices                    사이트 공지 목록. 모든 역할이 본다
//   POST   /api/notices         SiteNoticeDto    쓰기   (운영·소유자)
//   PUT    /api/notices/:id     SiteNoticeDto    고치기 (운영·소유자, 통째로 바꾼다)
//   DELETE /api/notices/:id                 지우기 (운영·소유자). 붙인 그림·'다시 보지 않기' 기록도 같이 지워진다
//   POST   /api/notice-images   multipart file   공지 그림 올리기 (운영·소유자) → { id }
//   GET    /api/notice-images/:id           그림 보기 (관리자 화면 미리 보기). 모든 역할
// 사이트 공지는 사용자 사이트 홈에 뜬다 (domains/site-notices). 예전의 '관리자 화면에 들어올 때 뜨는 관리자 공지'는 없앴다.
// 쓰기는 감사 기록에 남긴다 (system.switch · notice.create · notice.update · notice.delete)
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { AppException } from '../core/errors';
import {
  NOTICE_IMAGE_MAX_BYTES,
  SiteNoticeService,
} from '../domains/site-notices/site-notice.service';
import {
  SWITCH_KEYS,
  SwitchKey,
  SystemSettingsService,
} from '../domains/system-settings/system-settings.service';
import { AdminAuditService } from './admin-audit.service';
import { Actor } from './admin-auth.guard';
import type { AdminActor } from './admin-auth.service';
import { Can, Roles } from './admin-policy';
import { AdminSwitchDto, SiteNoticeDto } from './admin.schema';
import { changesOf } from './audit-context';

const ALL = ['OPS', 'SUPPORT', 'FINANCE'] as const;

@Controller('api')
export class AdminOpsController {
  constructor(
    private readonly siteNotices: SiteNoticeService,
    private readonly settings: SystemSettingsService,
    private readonly audit: AdminAuditService,
  ) {}

  // ---------- 긴급 설정 ----------

  @Get('emergency')
  @Roles(...ALL)
  emergency() {
    return this.settings.view();
  }

  @Put('emergency/:key')
  async setSwitch(
    @Actor() actor: AdminActor,
    @Param('key') key: string,
    @Body() dto: AdminSwitchDto,
  ) {
    if (!(SWITCH_KEYS as readonly string[]).includes(key))
      throw new AppException('NOT_FOUND', '그런 설정이 없어요.');
    const before = (await this.settings.view()).find((s) => s.key === key)?.on ?? null;
    await this.settings.set(key as SwitchKey, dto.on, actor.username);
    await this.audit.record(actor, {
      action: 'system.switch',
      target: { type: 'setting', id: key },
      changes: changesOf({ on: before }, { on: dto.on }),
      ...(dto.reason ? { reason: dto.reason } : {}),
    });
    return this.settings.view();
  }

  // ---------- 사이트 공지 ----------

  @Get('notices')
  @Roles(...ALL)
  notices() {
    return this.siteNotices.adminList();
  }

  @Post('notices')
  @Can('notices')
  async createNotice(@Actor() actor: AdminActor, @Body() dto: SiteNoticeDto) {
    const id = await this.siteNotices.create(actor.id, dto);
    await this.audit.record(actor, {
      action: 'notice.create',
      target: { type: 'notice', id },
      summary: { title: dto.title, display: dto.display, active: dto.active ?? true },
    });
    return { id };
  }

  @Put('notices/:id')
  @Can('notices')
  async updateNotice(
    @Actor() actor: AdminActor,
    @Param('id') id: string,
    @Body() dto: SiteNoticeDto,
  ) {
    // 바꾸기 전 공지: 어느 칸(제목·본문·기간·대상·켜기…)이 어떻게 바뀌었는지 남기려고
    const before = (await this.siteNotices.adminList()).find((n) => n.id === id);
    await this.siteNotices.update(id, dto);
    await this.audit.record(actor, {
      action: 'notice.update',
      target: { type: 'notice', id },
      changes: changesOf(before, { ...dto }),
    });
    return { id };
  }

  @Delete('notices/:id')
  @Can('notices')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteNotice(@Actor() actor: AdminActor, @Param('id') id: string) {
    const { title } = await this.siteNotices.remove(id);
    await this.audit.record(actor, {
      action: 'notice.delete',
      target: { type: 'notice', id },
      summary: { title },
    });
  }

  /** 그림 올리기. 파일 1개만, 5MB까지 (multer가 읽는 도중 끊는다) */
  @Post('notice-images')
  @Can('notices')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: NOTICE_IMAGE_MAX_BYTES, files: 1, fields: 0, parts: 1 },
    }),
  )
  uploadNoticeImage(@UploadedFile() file: Express.Multer.File | undefined) {
    return this.siteNotices.uploadImage(file);
  }

  @Get('notice-images/:id')
  @Roles(...ALL)
  async noticeImage(@Param('id') id: string, @Res() res: Response) {
    const bytes = await this.siteNotices.imageBytes(id);
    res.type('image/webp').set('Cache-Control', 'private, max-age=86400').send(bytes);
  }
}
