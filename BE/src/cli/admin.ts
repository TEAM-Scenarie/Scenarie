// 운영자용 서버 명령. (05_admin_access.md: 관리자 기능은 서버 로컬·VPN에서만)
//
// 계정 AI 장당 단가 같은 운영자 작업을 서버에 접속해 명령으로 처리한다 (같은 일을 관리자 화면 src/admin에서도 할 수 있다).
// 인터넷에 열린 API가 아니라 서버에 직접 접속한 사람만 실행할 수 있어서 별도 로그인 없이 동작한다.
//
// [사용법]  (개발: npm run admin:dev -- <명령>, 운영: npm run build 후 npm run admin -- <명령>)
//   usage:show <사용자ID> [YYYY-MM]                    계정의 AI 장당 단가와 그 달(생략하면 이번 달)의 현황·청구 금액 (요금제는 계정 단위)
//     → 삭제된 워크스페이스도 볼 수 있다 ([삭제됨 날짜] 표시). 삭제 전까지 확정된 사용량을 정산하려고 (usage.service.ts operatorPlan)
//   usage:price <사용자ID> <원|default>                계정 장당 단가 (소수 둘째 자리까지, default = 판 기본값·서버 기본값으로)
//     → 계약·플랜별 과금 조건이라 고객 API로는 바꿀 수 없게 운영자 명령으로만 둔다 (domains/usage/usage.service.ts)
//       운영자 동작이라 고객 활동 기록에는 남기지 않는다
//   admin:reset-owner-2fa --username <OWNER 아이디>  관리자 화면 OWNER의 2단계 인증 초기화 + 잠금 풀기 + 세션 모두 끊기
//     → 휴대폰을 잃어버린 OWNER가 화면에 들어갈 수 없을 때(다른 OWNER가 화면에서 초기화해 줄 수 없을 때)의 마지막 길.
//       npm run admin:reset-owner-2fa -- --username owner  (서버 컴퓨터에서만. 다음 로그인에서 2단계 인증을 다시 등록한다)
//       OWNER가 아닌 관리자는 화면 '관리자'에서 OWNER가 초기화한다.
//
// [--operator <관리자 아이디> (바꾸는 명령은 필수)]
//   usage:price, admin:reset-owner-2fa는 실행한 운영자를 관리자 계정 아이디로 적는다 (관리자 로그인은 아이디로 한다).
//   그 계정이 있고 막히지 않았는지 확인한 뒤, 관리자 화면에서 한 일과 같은 감사 기록(admin_audit_logs)에 그 사람 이름으로 남긴다
//   (개인정보의 안전성 확보조치 기준 제8조: 서버에 들어와 명령으로 처리한 것도 누가 했는지 남아야 한다).
//   예) npm run admin -- usage:price 01JB... 120 --operator ops@example.com
//
// [API 서버와 같은 설정을 쓰는 이유]
//   .env 검증·DB·메일 설정을 그대로 재사용하려고 Nest 앱을 HTTP 없이(createApplicationContext) 띄운다.
//   컨트롤러·워커는 불러오지 않는다 (CliModule).
import { ConsoleLogger, Logger, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { MONTH_PATTERN } from '../core/common/utils/month';
import { Env, validateEnv } from '../core/config/env.validation';
import { InfraModule } from '../core/infra/infra.module';
import { ServicesModule } from '../domains/services.module';
import { OperatorUsagePlan, UsageService } from '../domains/usage/usage.service';
import { UsagePlanSource } from '../domains/usage/usage.model';
import { planSourceLabel } from '../domains/plans/plan.rules';
import { PrismaService } from '../core/infra/prisma/prisma.service';
import { adminUsername } from '../admin/admin-auth.service';
import { AdminAuditService, AuditWho } from '../admin/admin-audit.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnv }),
    InfraModule,
    ServicesModule,
  ],
  providers: [AdminAuditService],
})
class CliModule {}

const USAGE = `사용법:
  usage:show <사용자ID> [YYYY-MM]
  usage:price <사용자ID> <원|default>
  admin:reset-owner-2fa --username <OWNER 아이디>
값을 바꾸는 명령(usage:price, admin:reset-owner-2fa)에는 --operator <관리자 아이디>를 붙여요.`;

// 실행한 운영자를 꼭 적어야 하는 명령 (위 [--operator])
const WRITE_COMMANDS = new Set(['usage:price', 'admin:reset-owner-2fa']);

/** 인자에서 --operator <아이디>를 빼낸다 (나머지 인자는 그대로 명령에 넘긴다) */
function takeOperator(args: string[]): { operator: string | null; rest: string[] } {
  const i = args.indexOf('--operator');
  if (i < 0) return { operator: null, rest: args };
  return { operator: args[i + 1] ?? null, rest: [...args.slice(0, i), ...args.slice(i + 2)] };
}

/** --operator 아이디의 관리자 (있고, 막히지 않았어야 한다). 감사 기록의 '누가'가 된다 */
async function operatorOf(prisma: PrismaService, raw: string): Promise<AuditWho> {
  const username = adminUsername(raw);
  const a = await prisma.adminUser.findUnique({ where: { username } });
  if (!a || a.disabledAt)
    throw new Error(`--operator: 쓸 수 있는 관리자 계정이 아닙니다: ${username}`);
  return { id: a.id, username: a.username, ip: 'cli' };
}

/**
 * "default" → null (서버 기본값으로 되돌림), 그 밖에는 숫자. 숫자가 아니면 사용법 오류.
 * 범위·소수 자리는 서비스가 확인한다 (usage.service.ts setUnitPrice)
 */
const numberOrDefault = (raw: string | undefined): number | null => {
  if (raw === undefined) throw new Error(USAGE);
  if (raw.toLowerCase() === 'default') return null;
  // Number('')는 0이 되므로 빈 값·공백은 따로 거른다
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error(`숫자 또는 default를 입력하세요: ${raw}`);
  return Number(raw);
};

const planLines = (p: OperatorUsagePlan) => {
  const source = (s: UsagePlanSource) => planSourceLabel(s, p.plan.edition);
  const q = p.quota;
  // 탈퇴한 계정은 이름 옆에 표시한다 (조회만 되고 단가는 바꿀 수 없다)
  const deleted = p.account.deletedAt ? `  [탈퇴 ${p.account.deletedAt.slice(0, 10)}]` : '';
  return [
    `${p.account.id}  ${p.account.name} <${p.account.email}>${deleted}`,
    `  장당 단가 ${p.plan.unitPriceKrw.toLocaleString('ko-KR')}원 (${source(p.plan.unitPriceSource)})`,
    `  ${q.month} 확정 ${q.used}장 · 생성 중 ${q.reserved}장`,
    // 정산 기준: 그 달에 확정된 장수와 청구 금액 (원장 확정 행의 합계 = 고객 화면의 월 확정 금액, 사용량 CSV의 청구 금액 합계)
    `  ${q.month} 청구 ${p.confirmed.images}장 · ${p.confirmed.amountKrw.toLocaleString('ko-KR')}원`,
  ].join('\n');
};

async function main(): Promise<void> {
  const [command, ...rawArgs] = process.argv.slice(2);
  const { operator, rest: args } = takeOperator(rawArgs);
  if (WRITE_COMMANDS.has(command) && !operator) {
    throw new Error(`${command}에는 --operator <관리자 아이디>가 필요합니다.

${USAGE}`);
  }
  // 시작 중의 Nest 안내 로그(모듈 초기화 등)는 명령 출력에 섞이지 않게 경고·오류만 남긴다.
  // 로거를 단계 목록(['error', 'warn'])이 아니라 ConsoleLogger 객체로 넘기는 이유: 단계 목록으로 넘기면 각 서비스의 Logger가
  // 처음 쓰일 때의 단계를 따로 복사해 두어, 아래에서 단계를 바꿔도 이미 한 번 로그를 쓴 서비스에는 반영되지 않는다.
  // 객체로 넘기면 모든 Logger가 이 객체 하나를 거쳐 찍으므로, useLogger로 바꾼 단계가 곧바로 모두에 적용된다
  const app = await NestFactory.createApplicationContext(CliModule, {
    logger: new ConsoleLogger({ logLevels: ['error', 'warn'] }),
  });
  // MAIL_DRIVER=console(개발·테스트)이면 메일을 보내지 않고 내용을 'log' 단계 로그로 찍는다 (core/infra/mail/mail.service.ts).
  // 경고·오류만 남기면 그 로그가 걸러져 명령이 보내는 메일 내용을 확인할 수 없으므로,
  // 시작이 끝난 뒤 'log' 단계를 켠다. 운영(SMTP)에서는 메일이 실제로 발송되므로 지금처럼 경고·오류만 둔다
  if (app.get(ConfigService<Env, true>).get('MAIL_DRIVER', { infer: true }) === 'console') {
    app.useLogger(['log', 'warn', 'error']);
  }
  try {
    const usage = app.get(UsageService);
    const audit = app.get(AdminAuditService);
    const who = operator ? await operatorOf(app.get(PrismaService), operator) : null;
    // 도메인 서비스가 끝난 바로 뒤에 감사 기록 (관리자 화면 admin.controller.ts와 같은 동작 이름, via: 'cli')
    const done = (
      action: string,
      target: { type: string; id: string },
      summary: Record<string, unknown> = {},
    ) => audit.record(who!, { action, target, summary: { ...summary, via: 'cli' } });
    switch (command) {
      case 'usage:show': {
        const [uid, month] = args;
        if (!uid) throw new Error(USAGE);
        if (month !== undefined && !MONTH_PATTERN.test(month)) {
          throw new Error(`월은 YYYY-MM 형식으로 입력하세요: ${month}`);
        }
        console.log(planLines(await usage.operatorPlan(uid, month)));
        break;
      }
      case 'usage:price': {
        const [uid, raw] = args;
        if (!uid) throw new Error(USAGE);
        const price = numberOrDefault(raw);
        const res = await usage.setUnitPrice(uid, price);
        await done('account.usage', { type: 'user', id: uid }, { unitPriceKrw: price });
        console.log(planLines(res));
        break;
      }
      case 'admin:reset-owner-2fa': {
        const i = args.indexOf('--username');
        const username = i >= 0 ? args[i + 1] : undefined;
        if (!username) throw new Error(USAGE);
        console.log(await resetOwner2fa(app.get(PrismaService), audit, who!, username));
        break;
      }
      default:
        throw new Error(USAGE);
    }
  } finally {
    await app.close();
  }
}

/** OWNER의 2단계 인증을 지우고 잠금을 풀고 세션을 모두 끊는다 (위 [사용법] admin:reset-owner-2fa) */
async function resetOwner2fa(
  prisma: PrismaService,
  audit: AdminAuditService,
  who: AuditWho,
  raw: string,
): Promise<string> {
  const username = adminUsername(raw);
  const admin = await prisma.adminUser.findUnique({ where: { username } });
  if (!admin) throw new Error(`그 아이디의 관리자가 없습니다: ${username}`);
  if (admin.role !== 'OWNER') {
    throw new Error(
      'OWNER만 이 명령으로 초기화합니다. 다른 역할은 관리자 화면에서 OWNER가 초기화하세요.',
    );
  }
  const revoked = await prisma.$transaction(async (tx) => {
    await tx.adminUser.update({
      where: { id: admin.id },
      data: {
        totpSecret: null,
        totpEnabledAt: null,
        totpLastStep: null,
        failedCount: 0,
        lockedUntil: null,
      },
    });
    const { count } = await tx.adminSession.updateMany({
      where: { adminId: admin.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await audit.write(tx, who, {
      action: 'admin.totp.reset',
      target: { type: 'admin', id: admin.publicId },
      summary: { username: admin.username, via: 'cli', revokedSessions: count },
    });
    return count;
  });
  return `${admin.username}: 2단계 인증을 지우고 잠금을 풀었습니다 (끊은 세션 ${revoked}개). 다음 로그인에서 다시 등록하세요.`;
}

main().catch((e: unknown) => {
  // AppException도 Error라서 message에 사람이 읽을 문장(예: "주문을 찾을 수 없습니다")이 들어 있다
  new Logger('admin').error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
