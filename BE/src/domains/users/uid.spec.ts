import { Prisma } from '../../generated/prisma/client';
import { createWithUid, newUid, UID_PATTERN } from './uid';

const conflict = (target: string) =>
  new Prisma.PrismaClientKnownRequestError('dup', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target },
  });

describe('UID', () => {
  it('newUid는 첫 자리가 0이 아닌 9자리 숫자다', () => {
    for (let i = 0; i < 1000; i++) expect(newUid()).toMatch(UID_PATTERN);
  });

  it('형식 검사: 9자리 숫자만, 첫 자리 0 불가', () => {
    expect(UID_PATTERN.test('123456789')).toBe(true);
    expect(UID_PATTERN.test('012345678')).toBe(false);
    expect(UID_PATTERN.test('12345678')).toBe(false);
    expect(UID_PATTERN.test('1234567890')).toBe(false);
    expect(UID_PATTERN.test('12345678a')).toBe(false);
  });

  it('UID가 겹치면 다시 뽑고, 다른 UNIQUE 위반은 그대로 올린다', async () => {
    let calls = 0;
    const made = await createWithUid((uid) => {
      calls++;
      if (calls < 3) throw conflict('users_uid_key');
      return Promise.resolve(uid);
    });
    expect(calls).toBe(3);
    expect(made).toMatch(UID_PATTERN);

    await expect(createWithUid(() => Promise.reject(conflict('users_email_key')))).rejects.toThrow(
      'dup',
    );
  });

  it('계속 겹치면 몇 번 뒤 포기한다', async () => {
    let calls = 0;
    await expect(
      createWithUid(() => {
        calls++;
        return Promise.reject(conflict('users_uid_key'));
      }),
    ).rejects.toThrow('dup');
    expect(calls).toBe(5);
  });
});
