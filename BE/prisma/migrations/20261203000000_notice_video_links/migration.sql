-- 사이트 공지의 영상 붙임(youtube·vimeo id)을 링크 붙임으로 바꾼다.
-- 공지 화면에 외부 플레이어(iframe)를 넣지 않기로 해서, 영상은 이제 유튜브·비메오 주소를 여는 링크 카드다 (site-notice.rules.ts).
-- 붙임 순서는 JSON_TABLE의 ORDINALITY(seq)로 지킨다: JSON_ARRAYAGG는 순서를 보장하지 않아 하위 질의에서 seq 순으로 정렬해 모은다
UPDATE site_notices n
SET n.embeds = (
  SELECT JSON_ARRAYAGG(x.item)
  FROM (
    SELECT j.seq,
      CASE j.kind
        WHEN 'youtube' THEN JSON_OBJECT('kind', 'link', 'title', '유튜브 영상', 'url', CONCAT('https://www.youtube.com/watch?v=', j.vid))
        WHEN 'vimeo' THEN JSON_OBJECT('kind', 'link', 'title', '비메오 영상', 'url', CONCAT('https://vimeo.com/', j.vid))
        ELSE j.item
      END AS item
    FROM JSON_TABLE(n.embeds, '$[*]' COLUMNS (
      seq FOR ORDINALITY,
      kind VARCHAR(20) PATH '$.kind',
      vid VARCHAR(40) PATH '$.videoId',
      item JSON PATH '$'
    )) j
    ORDER BY j.seq
  ) x
)
WHERE JSON_CONTAINS(n.embeds, '{"kind":"youtube"}') OR JSON_CONTAINS(n.embeds, '{"kind":"vimeo"}');
