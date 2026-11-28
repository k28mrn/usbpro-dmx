# リリース手順

メンテナー（このリポジトリの作者）向けの手順です。初回の 0.1.0 だけは手元から `npm publish` し、2 回目以降はタグを push すると GitHub Actions（`.github/workflows/publish.yml`）が npm に公開します。

## 仕組みの概要

- `publish.yml` は `v*.*.*` のタグの push で動きます。
  1. タグと package.json の `version` が一致するかを検査します（`v0.1.1` と `0.1.1`）。一致しなければ失敗します。
  2. そのバージョンが npm に公開済みなら、以降の手順を飛ばして成功で終わります。
  3. `npm ci` のあと `npm publish` を実行します。`prepublishOnly` が `npm run check`（lint・型検査・テスト・ビルド・スモークテスト・publint・attw）を走らせます。
  4. バージョンに `-` を含むプレリリース（例: `0.2.0-beta.1`）は、`latest` ではなく `next` の dist-tag で公開します。
- npm の認証には Trusted Publishing（OIDC）を使います。npm のトークンをリポジトリの secrets に置く必要はありません。
- 公開リポジトリから公開パッケージを Trusted Publishing で公開すると、provenance（ビルド元の証明）が自動で付きます。`--provenance` や `publishConfig.provenance` は不要です。初回の手元からの publish には provenance は付きません。

### Trusted Publishing の要件（npm 公式ドキュメントで確認した内容）

出典: <https://docs.npmjs.com/trusted-publishers>、<https://docs.npmjs.com/cli/v12/commands/npm-trust/>、<https://github.blog/changelog/2026-10-02-unvalidated-npm-trusted-publishing-configurations-now-expire>

- npm CLI 11.5.1 以上、Node.js 22.14.0 以上が必要です。`publish.yml` は Node 24（npm 11 系を同梱）を使い、npm が古ければ更新するステップも入れています。
- ワークフローに `id-token: write` の権限が必要です（`publish.yml` に設定済み）。
- GitHub がホストするランナーだけが対象です。セルフホストランナーには対応していません。
- package.json の `repository.url` が GitHub のリポジトリと一致している必要があります。
- Trusted Publisher の設定は保存時には検証されず、publish したときに初めてエラーになります。項目はすべて大文字・小文字を区別します。
- **新しく作った Trusted Publisher の設定は、作成から 2 日（48 時間）以内に最初の publish に成功しないと失効します。** 失効した設定は使えず、編集もできません。削除して作り直すと、また 2 日の猶予が始まります。一度 publish に成功した設定は失効しません。
- 2026 年 9 月 3 日以降に作った設定で既定で許可されるのは `npm stage publish`（承認待ちの公開）だけです。`publish.yml` は `npm publish` で直接公開するので、登録時に「Allowed actions」で `npm publish` を許可する必要があります。

## 初回（0.1.0）

### 0. 前提

- npm のアカウントで 2 要素認証（2FA）を有効にしておく。
- `gh auth status` で GitHub CLI にログインしていることを確認する。
- 作業ブランチ（docs-ci など）が main にマージ済みで、main が clean であること。

### 1. 実機確認

`docs/hardware-check.ja.md` に沿って、実機で 17 項目を確認します。すべて PASS（INFO・記録項目を除く）になったら、結果を記録します。失敗した項目があれば、修正してからやり直します。

### 2. リリース前の確認

```sh
git switch main
npm ci
npm run check
npm pack --dry-run
```

- `npm run check` がすべて成功すること。
- `npm pack --dry-run` の一覧に `dist/`、`src/`、`README.md`、`README.ja.md`、`LICENSE`、`package.json` が入り、`test/`、`examples/`、`docs/` が入っていないこと。

CHANGELOG.md の `## [0.1.0] - Unreleased` を公開日（例: `## [0.1.0] - 2026-12-01`）に書き換えてコミットします。

```sh
git commit -am "変更: 0.1.0 の公開日を CHANGELOG に記載"
```

### 3. GitHub リポジトリの作成と push

```sh
gh repo create k28mrn/usbpro-dmx --public --source . --remote origin --push \
  --description "ENTTEC DMX USB Pro controller for Node.js with an artnet-dmx compatible API"
gh run list --workflow ci.yml --limit 1
gh run watch   # CI の完了を待つ
```

CI（check ジョブと test マトリクス）がすべて成功することを確認します。README の CI バッジもここで有効になります。

### 4. npm にログイン

```sh
npm login     # ブラウザで認証する
npm whoami    # 自分のユーザー名が出ることを確認
```

### 5. 手元から publish

```sh
npm publish
npm view usbpro-dmx
```

- `prepublishOnly` で `npm run check` が走ってから公開されます。2FA のワンタイムパスワードを求められたら入力します。
- `npm view usbpro-dmx` で `0.1.0` が見えることを確認します。

### 6. Trusted Publisher の登録

npmjs.com でパッケージのページを開き、**Settings** の **Trusted Publisher** の節で、**Select your publisher** から **GitHub Actions** を選んで、次のとおり入力します。

| 項目 | 入力する値 |
|---|---|
| Organization or user | `k28mrn` |
| Repository | `usbpro-dmx` |
| Workflow filename | `publish.yml`（ファイル名だけ。`.github/workflows/` は付けない） |
| Environment name | 空欄 |
| Allowed actions | `npm publish` を許可する（`npm stage publish` は常に許可される。`npm dist-tag` は不要） |

保存したあと、同じ画面（**Packages** → **usbpro-dmx** → **Settings** → **Trusted publishing**）で設定を確認できます。

CLI でも登録できます（npm 11.15.0 以上と 2FA が必要。パッケージが公開済みであること）。

```sh
npm trust github usbpro-dmx --file publish.yml --repo k28mrn/usbpro-dmx --allow-publish
npm trust list usbpro-dmx
```

### 7. `v0.1.0` タグの push

```sh
git tag v0.1.0
git push origin v0.1.0
gh run watch
```

`publish.yml` が動き、「Check that the tag matches package.json」が成功し、「Skip if the version is already published」で `usbpro-dmx@0.1.0 is already on npm. Skipping publish.` と出て、残りのステップが飛ばされて成功することを確認します。

**注意:** このスキップでは publish しないので、手順 6 の Trusted Publisher の設定は検証されません。2 日以内に CI から publish しなければ、設定は失効します。失効しても困るのは次回のリリースだけなので、次回の手順 3 で状態を確かめて作り直してください。

### 8. 仕上げ（推奨）

- npmjs.com のパッケージの **Settings** → **Publishing access** で **Require two-factor authentication and disallow tokens** を選び、**Update Package Settings** で保存します。トークンでの publish を禁止しても、Trusted Publishing には影響しません。
- 初回の publish のためだけに作った npm のトークンがあれば、無効にします。
- 必要なら GitHub Release を作ります。

```sh
gh release create v0.1.0 --title v0.1.0 --notes "First release. See CHANGELOG.md."
```

## 2 回目以降

### 1. 変更を main に取り込む

機能や修正は通常どおり PR で main に取り込み、CI が成功していることを確認します。CHANGELOG.md の先頭に `## [Unreleased]` の節を作り、変更を書き足しておきます。

### 2. バージョンを上げる

リリース用のブランチでバージョンと CHANGELOG を更新し、PR で main に取り込みます。

```sh
git switch -c release/v0.1.1
npm version 0.1.1 --no-git-tag-version   # package.json と package-lock.json の version を更新
```

CHANGELOG.md の `## [Unreleased]` を `## [0.1.1] - YYYY-MM-DD` に書き換え、末尾にリンクを足します。

```markdown
[0.1.1]: https://github.com/k28mrn/usbpro-dmx/releases/tag/v0.1.1
```

```sh
git add package.json package-lock.json CHANGELOG.md
git commit -m "変更: バージョンを 0.1.1 に更新"
git push -u origin release/v0.1.1
gh pr create --fill
# CI の成功を確認してからマージする
```

バージョンの上げ方は Semantic Versioning に従います。0.x の間は、互換性を壊す変更で minor（0.1.x → 0.2.0）、それ以外で patch を上げます。

### 3. Trusted Publisher の状態を確認する

npmjs.com の **Settings** → **Trusted publishing** で、設定が失効していないかを確認します。初回のあと一度も CI から publish していない場合は、2 日で失効しています。失効していたら削除して作り直し（初回の手順 6 と同じ値）、**作り直してから 2 日以内に**次の手順でタグを push します。

### 4. タグを push する

```sh
git switch main
git pull
git tag v0.1.1
git push origin v0.1.1
gh run watch
```

タグは、package.json の `version` が `0.1.1` になっている main のコミットに付けてください。

### 5. 公開を確認する

```sh
npm view usbpro-dmx version   # 0.1.1
npm view usbpro-dmx dist-tags
```

npmjs.com のパッケージのページに provenance（ビルド元の GitHub Actions の実行）が表示されることも確認します。必要なら GitHub Release を作ります。

```sh
gh release create v0.1.1 --title v0.1.1 --notes "See CHANGELOG.md."
```

## 失敗したとき

| 症状 | 原因と対処 |
|---|---|
| 「Check that the tag matches package.json」で失敗 | タグと `version` が違う。`git push --delete origin v0.1.1` と `git tag -d v0.1.1` でタグを消し、正しいコミットに付け直す |
| publish で `E404 Not Found` / `ENEEDAUTH` | Trusted Publisher の設定と実行が一致していない。Organization or user・Repository・Workflow filename（大文字・小文字も）、Allowed actions に `npm publish` があるか、設定が失効していないか、package.json の `repository.url` を確認する |
| publish で `npm run check` が失敗 | main の状態に問題がある。修正をリリースし直す（同じバージョンのまま直すなら、タグを消して付け直す） |
| 同じタグでもう一度動かしたい | Actions の画面から再実行する。公開済みならスキップされるので、何度実行しても二重には公開されない |

一度公開したバージョンは、取り消しても同じ番号では公開し直せません。問題があれば、次のバージョン（patch）を出してください。
