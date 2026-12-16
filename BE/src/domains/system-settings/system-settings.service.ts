// 운영 스위치 (system_settings): 새 가입 막기 · AI 시안 만들기 멈춤 · 공유 링크 멈춤. 관리자 화면 '긴급 설정'에서 소유자만 바꾼다.
//
// [기본값]  행이 없으면 꺼짐. 단 새 가입 막기는 .env SIGNUP_OPEN=false면 켜짐으로 본다: DB로 옮기기 전부터 막아 둔 서버가
//   배포 직후에도 그대로 막혀 있게 (한 번 화면에서 바꾸면 그 뒤로는 DB 값이 이긴다).
// [짧은 캐시]  가입·생성·공유 링크 열기마다 DB를 읽지 않게 프로세스 안에 5초만 둔다. API 서버와 관리자 서버는 다른 프로세스라
//   관리자 화면에서 바꾸면 API 서버에는 최대 5초 뒤에 닿는다.
//   shortcut: 프로세스마다 따로 캐시한다, API 서버를 여러 대로 늘려 즉시 반영이 필요해지면 Redis pub/sub으로 지운다
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';

export const SWITCH_KEYS = ['signup_blocked', 'ai_paused', 'share_links_paused'] as const;
export type SwitchKey = (typeof SWITCH_KEYS)[number];
export type Switches = Record<SwitchKey, boolean>;

// 테스트(jest가 NODE_ENV=test)에서는 캐시하지 않는다: 관리자 앱에서 바꾼 값을 같은 테스트의 API 앱이 바로 봐야 한다
const TTL_MS = process.env.NODE_ENV === 'test' ? 0 : 5_000;

@Injectable()
export class SystemSettingsService {
  private cache: { at: number; value: Switches } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async switches(): Promise<Switches> {
    if (this.cache && Date.now() - this.cache.at < TTL_MS) return this.cache.value;
    const rows = await this.prisma.systemSetting.findMany({
      where: { key: { in: [...SWITCH_KEYS] } },
    });
    const got = new Map(rows.map((r) => [r.key, r.value]));
    const value: Switches = {
      signup_blocked:
        got.get('signup_blocked') ?? this.config.get('SIGNUP_OPEN', { infer: true }) === 'false',
      ai_paused: got.get('ai_paused') ?? false,
      share_links_paused: got.get('share_links_paused') ?? false,
    };
    this.cache = { at: Date.now(), value };
    return value;
  }

  /** 관리자 화면: 바꾼 사람·때와 함께 */
  async view() {
    const [value, rows] = await Promise.all([
      this.switches(),
      this.prisma.systemSetting.findMany({ where: { key: { in: [...SWITCH_KEYS] } } }),
    ]);
    const meta = new Map(rows.map((r) => [r.key, r]));
    return SWITCH_KEYS.map((key) => ({
      key,
      on: value[key],
      updatedBy: meta.get(key)?.updatedBy ?? null,
      updatedAt: meta.get(key)?.updatedAt.toISOString() ?? null,
    }));
  }

  async set(key: SwitchKey, on: boolean, by: string): Promise<void> {
    await this.prisma.systemSetting.upsert({
      where: { key },
      create: { key, value: on, updatedBy: by },
      update: { value: on, updatedBy: by },
    });
    this.cache = null;
  }

  async assertSignupOpen(): Promise<void> {
    if ((await this.switches()).signup_blocked)
      throw new AppException(
        'FORBIDDEN',
        '지금은 새 가입을 받지 않아요. 이미 만든 계정으로 로그인해 주세요.',
      );
  }

  async assertAiOpen(): Promise<void> {
    if ((await this.switches()).ai_paused)
      throw new AppException(
        'SERVICE_PAUSED',
        '지금은 AI 시안 만들기를 잠시 멈췄어요. 잠시 뒤에 다시 해 주세요.',
      );
  }

  async assertShareLinksOpen(): Promise<void> {
    if ((await this.switches()).share_links_paused)
      throw new AppException(
        'SERVICE_PAUSED',
        '지금은 공유 링크를 잠시 열 수 없어요. 잠시 뒤에 다시 열어 주세요.',
      );
  }
}
