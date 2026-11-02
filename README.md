# lovemsg

손가락을 하나씩 접으면 "I LOVE (이름) SO MUCH"가 완성되는 웹.
카메라로 손을 인식하고, 받는 사람 이름은 브라우저가 즉석에서 읽어 줍니다.

## 사용법

1. 받는 사람 이름을 입력합니다. (보내는 사람 이름과 배경 이미지는 선택)
2. 카메라를 켜고 두 손을 펼칩니다.
3. 손가락 위에 뜬 글자대로 하나씩 접습니다.
4. `l → o → v → e`를 0.8초 안에 이어서 접으면 LOVE가 재생됩니다.
5. 열 글자를 모두 듣고 두 손을 접은 채 잠시 기다리면 끝납니다.

## 음성 파일 준비

`public/` 폴더에 아래 8개 파일이 필요합니다.

```
i.m4a  l.m4a  o.m4a  v.m4a  e.m4a  so.m4a  much.m4a  love.m4a
```

macOS라면 아래 명령으로 한 번에 만들 수 있습니다.

```bash
rm -f public/*.m4a public/*.aiff

for pair in "i:eye" "l:el" "o:oh" "v:vee" "e:ee" "so:so" "much:much" "love:love"; do
  name="${pair%%:*}"
  text="${pair##*:}"
  say -v Samantha -o "public/$name.aiff" "$text"
  afconvert -f m4af -d aac "public/$name.aiff" "public/$name.m4a"
  rm "public/$name.aiff"
done
```

목소리를 바꾸려면 `say -v '?'`로 목록을 확인하고 `Samantha` 자리를 바꾸면 됩니다.
이름 부분은 파일이 필요 없습니다. 브라우저 TTS가 실시간으로 읽습니다.

## 실행

```bash
npm install
npm run dev
```

## 배포 (GitHub Pages)

1. `vite.config.js`의 `base`를 저장소 이름에 맞게 수정합니다. (`"/저장소명/"`)
2. 저장소 Settings → Pages → Source를 **GitHub Actions**로 설정합니다.
3. `main` 브랜치에 push하면 자동으로 빌드·배포됩니다.

## Inspiration

인스타그램에서 본 핸드 트래킹 영상에서 영감을 받아 시작한 프로젝트입니다.
원작자를 특정하지 못해 이름을 밝히지 못했습니다.
원작자가 확인되는 대로 이 문서에 작자와 원작물 링크를 바로 기재하겠습니다.

원작자: @bigturdsandwich 님

문의사항은 인스타그램 [@choihqmin](https://instagram.com/choihqmin) 으로 부탁드립니다.
