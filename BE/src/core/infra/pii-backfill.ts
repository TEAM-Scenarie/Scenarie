// 서버가 시작할 때 아직 암호화되지 않은 개인정보 칸을 암호화한다 (core/common/utils/pii.ts). 이미 된 행은 건너뛰어 몇 번 돌아도 같다.
// [왜 마이그레이션 SQL이 아닌가]  암호화 키가 .env에 있어 SQL로는 암호화할 수 없다.
// [왜 시작할 때 한 번인가]  대상(전화번호가 있는 사용자, 탈퇴자 결제 기록)이 적다. 그 사이에 읽히는 원문은 openPii가 그대로 돌려준다
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { isSealed, piiIndex, sealPii } from '../common/utils/pii';
import { PrismaService } from './prisma/prisma.service';

@Injectable()
export class PiiBackfill implements OnApplicationBootstrap {
  private readonly logger = new Logger(PiiBackfill.name);
  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap() {
    // 시작을 늦추지 않게 기다리지 않는다. 실패해도 다음 시작 때 다시 한다
    void this.run().catch((e: unknown) => this.logger.error(`개인정보 암호화 실패: ${String(e)}`));
  }

  async run(): Promise<number> {
    let n = 0;
    const users = await this.prisma.user.findMany({
      where: { phone: { not: null } },
      select: { id: true, phone: true },
    });
    for (const u of users) {
      if (!u.phone || isSealed(u.phone)) continue;
      // 조건부 갱신: 그 사이 사용자가 새 번호(암호화된 값)를 저장했으면 덮지 않는다
      n += (
        await this.prisma.user.updateMany({
          where: { id: u.id, phone: u.phone },
          data: { phone: sealPii(u.phone) },
        })
      ).count;
    }
    const rows = await this.prisma.withdrawnBillingRecord.findMany({
      select: { id: true, email: true, name: true },
    });
    for (const r of rows) {
      if (isSealed(r.email)) continue;
      await this.prisma.withdrawnBillingRecord.update({
        where: { id: r.id },
        data: {
          email: sealPii(r.email),
          emailIndex: piiIndex(r.email),
          name: isSealed(r.name) ? r.name : sealPii(r.name),
        },
      });
      n++;
    }
    if (n > 0) this.logger.log(`개인정보 ${n}건을 암호화했어요`);
    return n;
  }
}
