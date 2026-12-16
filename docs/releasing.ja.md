# リリース手順

メンテナー（このリポジトリの作者）向けの手順です。npm への公開は、タグの push で動く GitHub Actions（`.github/workflows/publish.yml`）が Trusted Publishing（OIDC）で行います。初回だけは、Trusted Publisher を登録するためにパッケージが registry に存在している必要があるので、先に手元から仮版（`0.1.0-rc.0`）を出し、本番の `0.1.0` は CI から出します。

コードブロックのコマンドには、コメントを付けていません。macOS の zsh は、対話シェルでは既定で `#` をコメントとして扱わない（`interactivecomments` がオフ）ため、行末に `# ...` の付いた行を貼ると、`#` 以降がそのままコマンドの引数に渡って失敗します（`npm error code EUSAGE`、`error: pathspec '#' did not match any file(s) known to git` など）。コマンドの説明は、コードブロックの前後の文に書いています。

## 現在の状態（2026-12-17 の 0.2.0 の公開時点）

- `0.1.0` は 2026-12-16 に公開済みです。初回の手順 5 で CI が公開する直前に、手元から `0.1.0` が公開されたため（§「0.1.0 の公開で起きたこと」）、**`0.1.0` には provenance が付いていません**。中身は、CI がタグ `v0.1.0` から作った tarball と同じです（shasum `f7faf7dade38e2fbc630fe83dd577c1296fe7b0e`）。
- `0.1.1` は 2026-12-16 に、タグ `v0.1.1` の push で CI（Trusted Publishing）から公開しました。provenance が付いています（`npm view usbpro-dmx@0.1.1 dist.attestations`）。
- `0.2.0` は 2026-12-17 に、同じくタグ `v0.2.0` の push で CI から公開しました。provenance が付いています。
- Trusted Publisher は 2026-12-16 14:06（UTC）に CLI で登録しました（`k28mrn/usbpro-dmx`、`publish.yml`、Environment `npm`、`npm publish` を許可）。`0.1.1` の公開が最初の成功なので、設定は検証済みで、失効しません。
- GitHub の Environment `npm` は作成済みです。作成時の設定は、**Deployment branches and tags** が `v*` のタグだけ、**Required reviewers** はなしです。
- npm の **Publishing access** は **Require two-factor authentication and disallow tokens** です。
- dist-tag は `latest: 0.2.0` だけです。`0.1.0-rc.0` は非推奨にしてあります。`0.0.0-stage` は npm が自動で作った仮置きの版です（§「npm の公開で分かったこと」）。
- GitHub Release は `v0.1.0`・`v0.1.1`・`v0.2.0` を作成済みです。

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

### npm の公開で分かったこと（2026-12 の 0.1.0 の公開で確認）

- **公開した版は、すぐには registry に出ません。** `npm publish` は `Your package is being processed and may take a few minutes to become available.` と表示して成功で終わり、npm が数分のあいだ処理してから一覧に出します（`0.1.0-rc.0` も `0.1.0` も約 2〜3 分）。そのあいだ、`npm view usbpro-dmx@<version>` は E404 を返し、`npm stage list` にも出ません。`npm view` の `time` に残る時刻は、処理が終わって一覧に出た時刻です。
- **処理中の版と同じ版をもう一度 publish すると、`E409 Cannot publish over previously staged version "<version>"` で拒否されます。** 二重には公開されません。`publish.yml` の「公開済みならスキップ」は `npm view` で判定するので、処理中の版を見つけられません。そのため、公開から数分のうちにワークフローを再実行すると、publish ジョブがこのエラーで失敗します。一覧に出てから再実行すれば、build ジョブがスキップして成功で終わります。
- **新しいパッケージを最初に公開すると、npm は `0.0.0-stage` という仮置きの版を自動で作り、`latest` をそれに向けます**（description は `Temporary package placeholder for staged publishing`、package.json だけの stub）。この時点でパッケージは registry に存在するので、最初の版がまだ処理中でも `npm trust` で Trusted Publisher を登録できます。最初の版が一覧に出ると、`latest` はその版に移ります（`--tag next` を付けて公開した仮版でも `latest` が仮版を指しました）。
- **2FA が無効なアカウントでは、手元から `npm publish` できません。** `E403 ... Two-factor authentication or granular access token with bypass 2fa enabled is required to publish packages.` で拒否されます。2FA にパスキーを使う場合、2FA が必要な操作（`npm publish`、`npm trust`、`npm dist-tag`、`npm deprecate` など）では、ブラウザでの認証を求められます。

## 0.1.0 の公開で起きたこと

次の公開で同じことを起こさないための記録です。

1. 手元から仮版 `0.1.0-rc.0` を `npm publish --tag next` で公開し、`git checkout` で package.json を `0.1.0` に戻し、`npm trust` で Trusted Publisher を登録した。
2. 仮版は処理中で、`npm view` ではまだ見えなかった。その状態で、`0.1.0` に戻したまま `npm publish --tag next` をもう一度実行したため、**`0.1.0` が手元から公開された**（provenance なし、dist-tag は `next`）。
3. その直後にタグ `v0.1.0` を push した。CI の build ジョブは、手元の `0.1.0` がまだ処理中で `npm view` に出ていなかったので公開済みと判定できず、publish ジョブが `E409 Cannot publish over previously staged version "0.1.0"` で失敗した。CI の tarball の shasum は手元のものと同じだった。
4. `0.1.0` が一覧に出てからワークフローを再実行し、build ジョブがスキップして成功で終わった。dist-tag を `latest: 0.1.0` だけに直し、`0.1.0-rc.0` を非推奨にした。

## 初回（0.1.0）

この節の手順は、2026-12-16 の 0.1.0 の公開で使い終わりました。0.1.0 の公開で分かった注意点を反映してあります。

### 0. 前提

- npm のアカウントで 2 要素認証（2FA）を有効にしておく。無効のままだと、手順 3 の `npm publish` が E403 で拒否される。`npm profile get` で `two-factor auth` が `auth-and-writes` になっていることを確認する。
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
gh run watch
```

`gh run watch` で CI の完了を待ち、CI（check ジョブと test マトリクス）がすべて成功することを確認します。README の CI バッジもここで有効になります。

- git の worktree の中では、`gh repo create --source .` が `current directory is not a git repository` で失敗することがあります。そのときは、メインのチェックアウト（main を checkout しているディレクトリ）で実行します。
- push すると Dependabot が依存の更新の PR を作ることがあります。公開が終わるまでマージしないでおきます。

### 3. 手元から仮版を出す

パッケージを registry に作るためだけの仮版 `0.1.0-rc.0` を、`next` の dist-tag で公開します。package.json と package-lock.json の変更はコミットせず、すぐに戻します。手順 1 から日にちが空いた場合は、先に `npm view usbpro-dmx` が E404 のままであることを確かめ直してください。

まず npm にログインします。`npm login` はブラウザで認証し、`npm whoami` で自分のユーザー名が出ることを確認します。

```sh
npm login
npm whoami
```

package.json と package-lock.json の version を `0.1.0-rc.0` に変えて公開し、すぐに `0.1.0` に戻します。`npm publish` は、prepublishOnly で `npm run check` が走ってから公開します。最後の `git status` で clean に戻ったことを確認します。

```sh
npm version 0.1.0-rc.0 --no-git-tag-version
npm publish --tag next
git checkout -- package.json package-lock.json
git status
```

- 2FA の認証（パスキーならブラウザでの認証、認証アプリならワンタイムパスワード）を求められたら、認証します。
- **`git checkout` で `0.1.0` に戻したあとは、手元で `npm publish` を実行しないでください。** `0.1.0` が手元から（provenance なしで）公開されてしまいます。0.1.0 はこれで手元から公開されました（§「0.1.0 の公開で起きたこと」）。仮版の公開がうまくいったかは、`npm publish` をやり直さずに、次の `npm view` で確かめます。
- 公開してから一覧に出るまで数分かかります。それまで `npm view` は E404 を返します。数分おいてから、`npm view usbpro-dmx versions` に `0.1.0-rc.0` が出ることを確認します。

```sh
npm view usbpro-dmx versions
```

- 新しいパッケージを最初に公開すると、`--tag next` を付けても `latest` が仮版を指します。手順 6 で `0.1.0` に向いたことを確認します。

### 4. Trusted Publisher を登録する（すぐに）

仮版の公開でパッケージが registry に存在する状態になったので、すぐに登録します。**登録した時点から 48 時間の猶予が始まります。** 仮版がまだ処理中で `npm view` に出ていなくても、npm が `0.0.0-stage` を作った時点でパッケージは存在するので、登録できます。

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

package.json の `version` が `0.1.0` の main のコミットにタグを付けて push します。`node -p` で `0.1.0` と出ることを確認してから、タグを付けます。

```sh
git switch main
git pull
node -p "require('./package.json').version"
```

```sh
git tag v0.1.0
git push origin v0.1.0
gh run watch
```

- push する前に、手順 3 のあと手元で `0.1.0` を publish していないことを確かめます。手元の公開が処理中だと、`npm view` に出ていなくても CI の publish が E409 で失敗します（§「0.1.0 の公開で起きたこと」）。
- build ジョブがタグと version の一致を検査し、`npm run check` と `npm pack` を行います。
- Environment `npm` に必須の承認者を設定している場合、publish ジョブは承認待ちで止まります。ワークフローの実行画面の **Review deployments** から `npm` を選び、**Approve and deploy** で承認します。
- publish ジョブが OIDC で `0.1.0` を公開します。これで Trusted Publisher の設定が検証済みになり、`0.1.0` には provenance が付きます。

### 6. 確認と後始末

公開から数分たって `0.1.0` が一覧に出てから確認します。`npm view` で provenance の predicateType（`https://slsa.dev/provenance/v1`）が出ること、`npm dist-tag ls` で `latest: 0.1.0` になっていることを確認します。

```sh
npm view usbpro-dmx@0.1.0 dist.attestations
npm dist-tag ls usbpro-dmx
```

仮版を指したまま残る `next` を消し、`latest: 0.1.0` だけになったことを確認します。

```sh
npm dist-tag rm usbpro-dmx next
npm dist-tag ls usbpro-dmx
```

- npmjs.com のパッケージのページにも provenance（ビルド元の GitHub Actions の実行）が表示されることを確認します。
- `latest` が `0.1.0` を指していなければ、`npm dist-tag add usbpro-dmx@0.1.0 latest` で直します。
- `next` は手順 3 の仮版の公開で作られ、`0.1.0` を公開した後も `0.1.0-rc.0` を指したまま残ります。残すと `npm install usbpro-dmx@next` で仮版が入ってしまうので消します。dist-tag の操作は Trusted Publishing ではできないので、手元から（2FA で認証して）行います。次にプレリリースを公開すると、publish ワークフローが `next` を作り直します。
- `0.0.0-stage`（npm が作った仮置きの版）は、そのまま残しておいてかまいません。`latest` が `0.1.0` を指していれば、インストールされることはありません。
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

リリース用のブランチでバージョンと CHANGELOG を更新し、PR で main に取り込みます。`npm version` で package.json と package-lock.json の version を更新します。

```sh
git switch -c release/v0.1.1
npm version 0.1.1 --no-git-tag-version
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
```

PR の CI が成功したことを確認してから、マージします。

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

公開から数分たって一覧に出てから確認します。`npm view usbpro-dmx version` が `0.1.1` になり、`dist.attestations` に provenance が出ることを確認します。

```sh
npm view usbpro-dmx version
npm dist-tag ls usbpro-dmx
npm view usbpro-dmx@0.1.1 dist.attestations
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
| publish で `E409 Cannot publish over previously staged version "<version>"` | 同じ版がすでに公開の処理中（直前の実行や、手元からの `npm publish`）。数分待って `npm view usbpro-dmx@<version>` で一覧に出たことを確かめてから、ワークフローを再実行する（build ジョブがスキップして成功する）。手元から公開された版なら provenance は付かない。中身が同じかは、`npm view usbpro-dmx@<version> dist.shasum` と、build ジョブの「Pack」のログの shasum を比べて確かめる |
| 手元の `npm publish` で `E403 ... Two-factor authentication or granular access token with bypass 2fa enabled is required to publish packages.` | アカウントの 2FA が無効。npmjs.com のアカウント設定で 2FA（パスキーなど）を有効にし、`npm profile get` で `two-factor auth` が `auth-and-writes` になったことを確かめてから再実行する |
| 貼ったコマンドが `npm error code EUSAGE` や `error: pathspec '#' did not match any file(s) known to git` で失敗する | 行末の `# コメント` ごと貼った。zsh は対話シェルでは `#` をコメントとして扱わない。コメントを外して実行する（`~/.zshrc` に `setopt interactivecomments` を書いておけば、コメントとして扱われる） |
| 同じタグでもう一度動かしたい | Actions の画面から再実行する。公開済みなら build ジョブがスキップし publish ジョブも動かないので、何度実行しても二重には公開されない。ただし、公開から数分の処理中は `npm view` に出ないため、publish ジョブが E409 で失敗する（二重には公開されない）。一覧に出てから再実行する |

一度公開したバージョンは、取り消しても同じ番号では公開し直せません。問題があれば、次のバージョン（patch）を出してください。
