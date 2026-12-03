# TsunagaRadar（ツナガレーダー）

好きな芸能人・スポーツ選手から「つながりの深い人」のネットワークを作り、
北海道で見られるテレビ・ラジオ（radiko）・TVer・ABEMA・ネットニュースからおすすめを毎朝届けるWebアプリです。

好きな人リストとおすすめ結果は **合言葉で暗号化** して保存しています（`data/*.enc`）。合言葉を知らない人には中身は読めません。

## しくみ
- 毎朝4:47（日本時間）に GitHub Actions が `scripts/update.mjs` を実行
- 人物ネットワーク: Claude と Gemini に同じ質問をし、両方が挙げた関係を「確実」、片方だけを「要確認」として扱う（30日ごとに作り直し）
- 番組: radiko（北海道＋エリアフリー）、NHK番組表API（任意）、TVer、北海道の民放・ABEMA は Gemini の Google検索で調査
- ニュース: Googleニュース

## 初期設定
1. Settings → Secrets and variables → Actions に次を登録
   - `PASSPHRASE` … 合言葉（ページで入力するものと同じ）
   - `GEMINI_API_KEY` / `ANTHROPIC_API_KEY`
   - `NHK_API_KEY`（任意）
2. Settings → Pages → Branch を `main` / `(root)` にして保存
3. Fine-grained トークンを作成（このリポジトリのみ、Contents: Read and write、Actions: Read and write）
4. ページを開いて合言葉とトークンを入力 → 「⭐好きな人」で登録して保存

## 注意
- TVer・radiko は公式に公開された仕組みではないため、仕様変更で取れなくなることがあります。
- AI検索で見つけた番組は「要確認」と表示されます。
