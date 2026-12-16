import { describeDevice, isNewDevice } from './user-agent';

const UA = {
  chromeWin:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  chromeWinNext:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  edgeWin:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.2849.68',
  safariMac:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  safariIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  chromeIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.90 Mobile/15E148 Safari/604.1',
  samsungAndroid:
    'Mozilla/5.0 (Linux; Android 14; SM-S921N) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
  whaleWin:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Whale/3.28.266.14 Safari/537.36',
  firefoxLinux: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
  kakaoAndroid:
    'Mozilla/5.0 (Linux; Android 14; SM-S921N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 KAKAOTALK 10.8.5',
};

describe('describeDevice', () => {
  it('대표적인 브라우저·OS를 "브라우저 · OS"로 줄인다', () => {
    expect(describeDevice(UA.chromeWin)).toBe('Chrome · Windows');
    expect(describeDevice(UA.edgeWin)).toBe('Edge · Windows'); // Chrome 문자열이 같이 있어도 Edge
    expect(describeDevice(UA.safariMac)).toBe('Safari · macOS');
    expect(describeDevice(UA.safariIphone)).toBe('Safari · iOS'); // "like Mac OS X"가 있어도 iOS
    expect(describeDevice(UA.chromeIphone)).toBe('Chrome · iOS');
    expect(describeDevice(UA.samsungAndroid)).toBe('Samsung Internet · Android');
    expect(describeDevice(UA.whaleWin)).toBe('Whale · Windows');
    expect(describeDevice(UA.firefoxLinux)).toBe('Firefox · Linux');
    expect(describeDevice(UA.kakaoAndroid)).toBe('카카오톡 · Android');
  });

  it('없거나 알아볼 수 없으면 "알 수 없는 기기", 한쪽만 알면 그것만', () => {
    expect(describeDevice(undefined)).toBe('알 수 없는 기기');
    expect(describeDevice(null)).toBe('알 수 없는 기기');
    expect(describeDevice('   ')).toBe('알 수 없는 기기');
    expect(describeDevice('curl/8.5.0')).toBe('알 수 없는 기기');
    expect(describeDevice('SomeApp/1.0 (Windows NT 10.0)')).toBe('Windows');
  });
});

describe('isNewDevice', () => {
  it('최근에 쓴 기기가 하나도 없으면 어떤 기기든 새 기기다 (첫 로그인 제외는 부르는 쪽이 판단)', () => {
    expect(isNewDevice(UA.chromeWin, [])).toBe(true);
    expect(isNewDevice(undefined, [])).toBe(true);
  });

  it('브라우저 버전만 바뀐 같은 기기는 새 기기가 아니다', () => {
    expect(isNewDevice(UA.chromeWinNext, [UA.chromeWin])).toBe(false);
  });

  it('브라우저나 OS가 다르면 새 기기다', () => {
    expect(isNewDevice(UA.safariIphone, [UA.chromeWin, UA.edgeWin])).toBe(true);
    expect(isNewDevice(UA.edgeWin, [UA.chromeWin])).toBe(true);
  });

  it('User-Agent가 없는 요청끼리는 같은 기기로 본다', () => {
    expect(isNewDevice(undefined, [null])).toBe(false);
    expect(isNewDevice(undefined, [UA.chromeWin])).toBe(true);
  });
});
