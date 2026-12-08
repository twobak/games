# 게임 폴더

승인된 게임은 게임마다 폴더를 하나 만들어 넣습니다.

```
games/
  star-cat/              ← 폴더 이름은 영문 소문자·숫자·하이픈 권장 (예: star-cat)
    index.html
```

게임을 추가하는 순서:

1. `games/<slug>/index.html` 파일을 올린다. (`<slug>`는 영문 소문자·숫자·하이픈)
2. 루트의 `games.json`에 한 줄 추가한다.

```json
{
  "games": [
    {
      "slug": "star-cat",
      "title": "별을 먹는 고양이",
      "author": "yuna",
      "emoji": "🐱",
      "description": "윤아가 만든 점프 게임",
      "title_en": "Star-Eating Cat",
      "description_en": "A jumping game made by Yuna",
      "title_th": "แมวกินดาว",
      "description_th": "เกมกระโดดที่ยูนาสร้าง",
      "tint": "#ffe9cf"
    }
  ]
}
```

- `title`·`emoji`·`description`은 화면에 보이는 값이고, `slug`는 위 폴더 이름과 같아야 합니다.
- `author`는 만든 사람입니다. `yunu`(윤우) 또는 `yuna`(윤아)를 넣으면 첫 화면에서 제목 뒤에
  `별을 먹는 고양이 _by. yuna` 처럼 표시됩니다. `author`를 비우면 제목만 나옵니다.
- `title_en`·`description_en`(영어), `title_th`·`description_th`(태국어)는 태국 친구들을 위한 표기입니다.
  비워 두면 그 줄은 화면에 나오지 않습니다.
- `tint`는 카드 배경 색입니다(생략하면 여섯 색을 번갈아 씁니다).
- 목록은 이 파일을 그대로 읽으므로, 여기에 추가만 하면 첫 화면에 바로 카드가 생깁니다.
