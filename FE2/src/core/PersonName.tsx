/**
 * 소식·기록·의견에 나오는 사람 이름: 굵게 보이고, 마우스를 올리거나 키보드로 오거나 누르면 사람 카드가 뜬다 (디스코드처럼).
 * 카드를 열고 닫는 일과 내용은 앱에 하나뿐인 사람 카드 층(core/ProfileCard.tsx)이 data-person으로 알아서 한다.
 * 예전에는 이 컴포넌트가 작업실 팀원 목록을 받아 카드를 직접 그렸다: 광고주 화면·나간 사람은 카드가 비고, 쪽지·사람 목록의
 * 이름에는 카드가 없어 곳마다 달랐다. 이제 이름이 있는 곳 어디서나 같은 카드다.
 * userId를 모르는 이름(탈퇴한 사람 등)은 카드 없이 글자만.
 * inLink: 줄 전체가 링크인 곳(홈 소식). 링크 안에 단추를 둘 수 없어 글자 칸으로 둔다 (누름이 이동으로 번지지 않게 카드 층이 막는다)
 */
export function PersonName({ person, inLink = false }: { person: { userId?: string; name: string }; inLink?: boolean }) {
  if (!person.userId) return <b className="person-name">{person.name}</b>;
  return inLink ? (
    <b className="person-name" data-person={person.userId}>
      {person.name}
    </b>
  ) : (
    <button type="button" className="person-name person-name__btn" data-person={person.userId} aria-haspopup="dialog">
      {person.name}
    </button>
  );
}
