// 생성 실패 문구 단위 테스트. (실행: npx jest generation-error)
import { INTERNAL_GENERATION_MESSAGE, publicGenerationMessage } from './generation-error';

describe('publicGenerationMessage', () => {
  it('서버 내부 오류는 고정 문구만 돌려준다', () => {
    expect(publicGenerationMessage('INTERNAL')).toBe(INTERNAL_GENERATION_MESSAGE);
  });

  it('공급사 오류는 상태별로 정해 둔 문구를 돌려준다', () => {
    expect(publicGenerationMessage('PROVIDER_UNREACHABLE')).toContain('연결하지 못했어요');
    expect(publicGenerationMessage('PROVIDER_BAD_RESPONSE')).toContain('응답을 처리하지 못했어요');
    expect(publicGenerationMessage('PROVIDER_429')).toContain('요청이 많아');
    expect(publicGenerationMessage('PROVIDER_503')).toContain('일시적인 오류');
    expect(publicGenerationMessage('PROVIDER_401')).toContain('관리자에게 문의');
    expect(publicGenerationMessage('PROVIDER_400')).toContain('지시 내용을 바꿔');
  });

  it('모르는 코드는 일반 실패 문구를 돌려준다', () => {
    expect(publicGenerationMessage('MOCK_REJECTED')).toBe(
      'AI 시안을 만들지 못했어요. 다시 시도해 주세요.',
    );
  });

  it('어떤 코드든 문구에 코드 이외의 입력이 섞이지 않는다', () => {
    // 문구는 코드만으로 정해지므로, 같은 분류의 코드는 같은 문구다
    expect(publicGenerationMessage('PROVIDER_500')).toBe(publicGenerationMessage('PROVIDER_502'));
    expect(publicGenerationMessage('PROVIDER_404')).toBe(publicGenerationMessage('PROVIDER_400'));
  });
});
