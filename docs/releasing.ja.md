# リリース手順

メンテナー（このリポジトリの作者）向けの手順です。npm への公開は、タグの push で動く GitHub Actions（`.github/workflows/publish.yml`）が Trusted Publishing（OIDC）で行います。初回だけは、Trusted Publisher を登録するためにパッケージが registry に存在している必要があるので、先に手元から仮版（`0.1.0-rc.0`）を出し、本番の `0.1.0` は CI から出します。

## 仕組みの概要

`publish.yml` は `v*.*.*` のタグの push で動き、2 つのジョブに分かれています。

- **build ジョブ**（権限は `contents: read` だけ）
  1. タグと package.json の `version` が一致するかを検査します（`v0.1.1` と `0.1.1`）。一致しなければ失敗します。
  2. そのバージョンが npm に公開済みなら、以降の手順を飛ばして成功で終わります（publish ジョブも動きません）。
  3. `npm ci` → `npm run check`（lint・型検査・テスト・ビルド・スモークテスト・publint・attw）→ `npm pack` で tarball を作り、artifact としてアップロードします。依存のキャッシュは使いません（キャッシュ汚染の対策）。
  4. バージョンに `-` を含むプレリリース（例: `0.2.0-beta.1`）は `next`、それ以外は `latest` の dist-tag を publish ジョブに渡します。
- **publish ジョブ**（`environment: npm`、権限は `contents: read` と `id-token: write`）
  - リポジトリの checkout も `npm ci` もせず、build ジョブの tarball だけをダウンロードして `npm publish ./<tarball> --ignore-scripts --access public --tag <dist-tag>` を実行します。OIDC のトークンを扱うジョブで、依存パッケージのコードやスクリプトを一切動かさないためです。
  - 公開の直前に、tarball の中の `package/package.json` の `name` が `usbpro-dmx`、`version` がタグ（先頭の `v` を除く）と一致することを、`tar` と Node の標準機能だけで検査します。一致しなければ公開せずに失敗します。
  - npm の認証は Trusted Publishing（OIDC）で行います。npm のトークンをリポジトリの secrets に置く必要はありません。
  - 公開リポジトリから公開パッケージを Trusted Publishing で公開すると、provenance（ビルド元の証明）が自動で付きます。`--provenance` や `publishConfig.provenance` は不要です。手元から出す仮版には provenance は付きません。

### 公式ドキュメントと npm CLI で確認した内容

出典: <https://docs.npmjs.com/trusted-publishers>、<https://docs.npmjs.com/cli/v11/commands/npm-trust>、<https://docs.npmjs.com/cli/v11/commands/npm-publish>、<https://github.blog/changelog/2026-10-02-unvalidated-npm-trusted-publishing-configurations-now-expire>（2026-11-29 に確認）

- Trusted Publishing には npm CLI 11.5.1 以上と Node.js 22.14.0 以上が必要です。`publish.yml` は Node 24 を使います（Node 24.5.0 以降は npm 11.5.1 以上を同梱。2026-11 時点の GitHub のランナーは Node 24.22.3 / npm 11.19.1）。
- ワークフローに `id-token: write` の権限が必要です（publish ジョブに設定済み）。
- GitHub がホストするランナーだけが対象です。セルフホストランナーには対応していません。
- package.json の `repository.url` が GitHub のリポジトリと一致している必要があります（大文字・小文字も区別）。
- Trusted Publisher の設定は保存時には検証されず、publish したときに初めてエラーになります。項目はすべて大文字・小文字を区別し、完全に一致している必要があります。
- **新しく作った Trusted Publisher の設定は、作成から 48 時間（2 日）以内に最初の publish に成功しないと失効します。** 最初の publish に成功すると検証済みになり、以後は失効しません。失効した設定は使えず、編集もできません。削除して作り直すと、また 48 時間の猶予が始まります。
- 2026 年 9 月 3 日より後に作った設定は、既定では `npm stage publish`（承認待ちの公開）しか許可しません。`publish.yml` は `npm publish` で直接公開するので、登録時に **Allowed actions** で `npm publish` を許可します。
- 設定するには、パッケージがすでに registry に存在している必要があります（`npm trust` のドキュメントに明記。web 画面もパッケージの設定画面から登録する）。
- `npm publish ./<file>.tgz` のように tarball を指定して公開できます（相対パスは `./` で始める）。npm CLI 11.19.1 のソースで次のことを確認しました。
  - OIDC のトークン交換は、ディレクトリでも tarball でも同じように、tarball の中の package.json の `name` に対して行われる。
  - provenance の自動付与も同じで、tarball の sha512 を subject として署名される。条件は、GitHub Actions の OIDC トークンの `repository_visibility` が `public` で、registry 上のパッケージが公開であること（だから初回は仮版で先にパッケージを作っておく）。
  - tarball を公開するときは `prepublishOnly` などのライフサイクルスクリプトは動かない（`--ignore-scripts` は念のための明示）。
  - プレリリースのバージョンは `--tag` を付けないと公開を拒否される。

## 初回（0.1.0）

### 0. 前提

- npm のアカウントで 2 要素認証（2FA）を有効にしておく。
- `gh auth status` で GitHub CLI にログインしていることを確認する。
- 手元の npm が 11.15.0 以上であること（`npm trust` を使う場合）。`npm --version` で確認する。
- 手順 3〜5 は続けて行う。手順 4 で Trusted Publisher を登録してから 48 時間以内に手順 5 の CI の publish を成功させる必要があるため、時間に余裕があるときに始める。

### 1. パッケージ名が空いていることを確認する

GitHub にリポジトリを作る前に確認します。

```sh
npm view usbpro-dmx
```

`npm error code E404`（`404 Not Found`）になれば、名前は空いています。ほかの人がすでに公開していたら、ここで止めて名前を考え直してください（リポジトリ名・package.json の `name`・`repository.url`・README などを変えることになるため、リポジトリを作る前に決めておきます）。

### 2. 実機確認と修正、CHANGELOG、push と CI

`docs/hardware-check.ja.md` に沿って、実機で 17 項目を確認します。すべて PASS（INFO・記録項目を除く）になったら、結果を記録します。失敗した項目があれば、修正してからやり直します。

作業ブランチが main にマージ済みで、main が clean であることを確認してから、リリース前の確認をします。

```sh
git switch main
npm ci
npm run check
npm pack --dry-run
```

- `npm run check` がすべて成功すること。
- `npm pack --dry-run` の一覧に `dist/`、`src/`、`README.md`、`README.ja.md`、`LICENSE`、`package.json` が入り、`test/`、`examples/`、`docs/` が入っていないこと。

CHANGELOG.md の `## [0.1.0] - Unreleased` を公開予定日（例: `## [0.1.0] - 2026-12-01`）に書き換えてコミットします。

```sh
git commit -am "変更: 0.1.0 の公開日を CHANGELOG に記載"
```

GitHub にリポジトリを作って push し、CI が通ることを確認します。

```sh
gh repo create k28mrn/usbpro-dmx --public --source . --remote origin --push \
  --description "ENTTEC DMX USB Pro controller for Node.js with an artnet-dmx compatible API"
gh run list --workflow ci.yml --limit 1
gh run watch   # CI の完了を待つ
```

CI（check ジョブと test マトリクス）がすべて成功することを確認します。README の CI バッジもここで有効になります。

### 3. 手元から仮版を出す

パッケージを registry に作るためだけの仮版 `0.1.0-rc.0` を、`next` の dist-tag で公開します。package.json と package-lock.json の変更はコミットせず、すぐに戻します。手順 1 から日にちが空いた場合は、先に `npm view usbpro-dmx` が E404 のままであることを確かめ直してください。

```sh
npm login                                      # ブラウザで認証する
npm whoami                                     # 自分のユーザー名が出ることを確認
npm version 0.1.0-rc.0 --no-git-tag-version    # package.json と package-lock.json の version を変える
npm publish --tag next                         # prepublishOnly で npm run check が走ってから公開される
git checkout -- package.json package-lock.json # version を 0.1.0 に戻す
git status                                     # clean であることを確認
npm view usbpro-dmx versions                   # 0.1.0-rc.0 が出ること
```

- 2FA のワンタイムパスワードを求められたら入力します。
- 新しいパッケージを最初に公開すると、`--tag next` を付けても `latest` が仮版を指すことがあります。手順 6 で `0.1.0` に向いたことを確認します。

### 4. Trusted Publisher を登録する（すぐに）

仮版の公開でパッケージが registry に存在する状態になったので、すぐに登録します。**登録した時点から 48 時間の猶予が始まります。**

先に GitHub 側に Environment `npm` を作っておきます（任意ですが推奨。§「Environment `npm` の設定」）。作らなくても、ワークフローが初めて `environment: npm` のジョブを動かしたときに、保護ルールのない Environment が自動で作られます。

**web 画面で登録する場合**: npmjs.com でパッケージのページを開き、**Settings** の **Trusted Publisher** の節で、**Select your publisher** から **GitHub Actions** を選んで、次のとおり入力して保存します。

| 項目 | 入力する値 |
|---|---|
| Organization or user | `k28mrn` |
| Repository | `usbpro-dmx` |
| Workflow filename | `publish.yml`（ファイル名だけ。`.github/workflows/` は付けない） |
| Environment name | `npm`（`publish.yml` の publish ジョブの `environment: npm` と一致させる） |
| Allowed actions | `npm publish` を許可する（`npm stage publish` は常に許可される。`npm dist-tag` は不要） |

保存したあと、**Packages** → **usbpro-dmx** → **Settings** → **Trusted publishing** で設定を確認できます。

**CLI で登録する場合**（npm 11.15.0 以上、2FA が有効なアカウントでログイン済みであること）:

```sh
npm trust github usbpro-dmx --file publish.yml --repo k28mrn/usbpro-dmx --env npm --allow-publish
npm trust list usbpro-dmx
```

- `npm trust` のドキュメントでは、CLI で扱える設定はパッケージごとに 1 つです。CLI で作り直すときは `npm trust list usbpro-dmx` で ID を調べ、`npm trust revoke usbpro-dmx --id <ID>` で消してから登録します。
- `--allow-publish` か `--allow-stage-publish` のどちらかが必須です。この手順では `--allow-publish` を指定します。

### 5. 48 時間以内に `v0.1.0` タグを push する

package.json の `version` が `0.1.0` の main のコミットにタグを付けて push します。

```sh
git switch main
git pull
node -p "require('./package.json').version"   # 0.1.0
git tag v0.1.0
git push origin v0.1.0
gh run watch
```

- build ジョブがタグと version の一致を検査し、`npm run check` と `npm pack` を行います。
- Environment `npm` に必須の承認者を設定している場合、publish ジョブは承認待ちで止まります。ワークフローの実行画面の **Review deployments** から `npm` を選び、**Approve and deploy** で承認します。
- publish ジョブが OIDC で `0.1.0` を公開します。これで Trusted Publisher の設定が検証済みになり、`0.1.0` には provenance が付きます。

### 6. 確認と後始末

```sh
npm view usbpro-dmx@0.1.0 dist.attestations   # provenance の predicateType（https://slsa.dev/provenance/v1）が出る
npm dist-tag ls usbpro-dmx                    # latest: 0.1.0 になっていること
npm dist-tag rm usbpro-dmx next               # 仮版を指したまま残る next を消す
npm dist-tag ls usbpro-dmx                    # latest: 0.1.0 だけになっていること
```

- npmjs.com のパッケージのページにも provenance（ビルド元の GitHub Actions の実行）が表示されることを確認します。
- `latest` が `0.1.0` を指していなければ、`npm dist-tag add usbpro-dmx@0.1.0 latest` で直します。
- `next` は手順 3 の仮版の公開で作られ、`0.1.0` を公開した後も `0.1.0-rc.0` を指したまま残ります。残すと `npm install usbpro-dmx@next` で仮版が入ってしまうので消します。dist-tag の操作は Trusted Publishing ではできないので、手元から（2FA のワンタイムパスワードを入力して）行います。次にプレリリースを公開すると、publish ワークフローが `next` を作り直します。
- 任意で、仮版を非推奨にします（インストールしようとした人に警告が出ます）。

  ```sh
  npm deprecate usbpro-dmx@0.1.0-rc.0 "Pre-release made only to register the package. Use 0.1.0 or later."
  ```

- npmjs.com のパッケージの **Settings** → **Publishing access** で **Require two-factor authentication and disallow tokens** を選び、**Update Package Settings** で保存します。トークンでの publish を禁止しても、Trusted Publishing には影響しません。
- 仮版の publish のためだけに作った npm のトークンがあれば、無効にします。
- 必要なら GitHub Release を作ります。

  ```sh
  gh release create v0.1.0 --title v0.1.0 --notes "First release. See CHANGELOG.md."
  ```

### CI の publish が失敗した場合

- **48 時間以内に直して再実行します。** 原因（下の「失敗したとき」の表）を直したら、Actions の画面から失敗した実行を再実行します。ワークフローやソースを直した場合は、タグを付け直して push します（`git push --delete origin v0.1.0`、`git tag -d v0.1.0` のあと、手順 5 をやり直す）。
- **48 時間以内に直せなければ**、手元から `0.1.0` を出します（`npm publish`。この版には provenance は付きません）。Trusted Publisher の設定は失効するので、次のリリースの直前に削除して作り直し、作り直してから 48 時間以内にそのリリースのタグを push します。

## Environment `npm` の設定

publish ジョブは GitHub の Environment `npm` で動きます。Environment は、Trusted Publisher の **Environment name**（CLI では `--env`）と一致させる必要があります。一致しないと OIDC での publish が拒否されます。

リポジトリの **Settings** → **Environments** → **New environment** で `npm` を作り、必要なら次の保護ルールを設定します（任意、推奨）。

- **Required reviewers**: 自分を必須の承認者にすると、タグを push しても承認するまで publish されません。誤ったタグの push で即公開されるのを防げます。1 人で運用する場合、**Prevent self-review** を有効にすると自分の実行を承認できなくなるので、有効にしないでください。
- **Deployment branches and tags**: **Selected branches and tags** を選び、Tag のルールで `v*` を追加すると、`v` で始まるタグからの実行だけがこの Environment を使えます。

保護ルールを変えても、Trusted Publisher の設定を作り直す必要はありません（Environment の名前を変えた場合は、Trusted Publisher の Environment name も合わせて変えます）。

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

バージョンの上げ方は Semantic Versioning に従います。0.x の間は、互換性を壊す変更で minor（0.1.x → 0.2.0）、それ以外で patch を上げます。プレリリース（例: `0.2.0-beta.1`）は `next` の dist-tag で公開されます。

### 3. タグを push する

```sh
git switch main
git pull
git tag v0.1.1
git push origin v0.1.1
gh run watch
```

- タグは、package.json の `version` が `0.1.1` になっている main のコミットに付けてください。
- Environment `npm` に必須の承認者を設定している場合は、publish ジョブが承認待ちになります。実行画面の **Review deployments** から `npm` を選び、**Approve and deploy** で承認します。
- 初回の `0.1.0` を CI から出せず手元から出した場合は、タグを push する前に Trusted Publisher の設定が失効していないか（npmjs.com の **Settings** → **Trusted publishing**）を確認し、失効していれば削除して作り直してから 48 時間以内に push します。

### 4. 公開を確認する

```sh
npm view usbpro-dmx version                    # 0.1.1
npm dist-tag ls usbpro-dmx
npm view usbpro-dmx@0.1.1 dist.attestations    # provenance が付いていること
```

必要なら GitHub Release を作ります。

```sh
gh release create v0.1.1 --title v0.1.1 --notes "See CHANGELOG.md."
```

## 失敗したとき

| 症状 | 原因と対処 |
|---|---|
| 「Check that the tag matches package.json」で失敗 | タグと `version` が違う。`git push --delete origin v0.1.1` と `git tag -d v0.1.1` でタグを消し、正しいコミットに付け直す |
| 「Check the package in the tarball」で失敗 | build ジョブが作った tarball の `name` か `version` が想定と違う。build ジョブの照合は通っているはずなので、pack の手順やアップロードした artifact を確認する |
| build ジョブの `npm run check` が失敗 | main の状態に問題がある。修正をリリースし直す（同じバージョンのまま直すなら、タグを消して付け直す） |
| publish ジョブが承認待ちのまま | Environment `npm` に必須の承認者がいる。実行画面の **Review deployments** で承認する |
| publish で `ENEEDAUTH`（`Unable to authenticate`）/ `E404 Not Found` | Trusted Publisher の設定と実行が一致していない。Organization or user・Repository・Workflow filename・Environment name（大文字・小文字も）、Allowed actions に `npm publish` があるか、設定が失効していないか、package.json の `repository.url` を確認する |
| publish で `You must specify a tag using --tag when publishing a prerelease version` | プレリリースに `--tag` が付いていない。build ジョブの dist-tag の判定（バージョンに `-` を含むか）を確認する |
| 同じタグでもう一度動かしたい | Actions の画面から再実行する。公開済みなら build ジョブがスキップし publish ジョブも動かないので、何度実行しても二重には公開されない |

一度公開したバージョンは、取り消しても同じ番号では公開し直せません。問題があれば、次のバージョン（patch）を出してください。
