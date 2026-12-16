// 썸네일 유무(hasThumbnail): 형식 + 화소 상한. 업로드가 썸네일을 건너뛴 아주 큰 이미지에 true를 주면 미리보기가 404로 깨진다
import { hasThumbnail } from './file.model';

describe('hasThumbnail', () => {
  it('상한(1.2억 화소)을 넘는 JPEG는 썸네일이 없다', () => {
    expect(hasThumbnail({ mimeType: 'image/jpeg', width: 12000, height: 10500 })).toBe(false);
  });
  it('보통 크기 JPEG는 썸네일이 있다', () => {
    expect(hasThumbnail({ mimeType: 'image/jpeg', width: 4000, height: 3000 })).toBe(true);
  });
  it('HEIC는 썸네일을 만들지 않는다', () => {
    expect(hasThumbnail({ mimeType: 'image/heic', width: null, height: null })).toBe(false);
  });
});
