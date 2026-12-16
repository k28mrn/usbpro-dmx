# usbpro-dmx

[![npm version](https://img.shields.io/npm/v/usbpro-dmx.svg)](https://www.npmjs.com/package/usbpro-dmx)
[![CI](https://github.com/k28mrn/usbpro-dmx/actions/workflows/ci.yml/badge.svg)](https://github.com/k28mrn/usbpro-dmx/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/k28mrn/usbpro-dmx/blob/main/LICENSE)

[English](https://github.com/k28mrn/usbpro-dmx/blob/main/README.md) | 日本語

Node.js から ENTTEC DMX USB Pro 経由で DMX512 を送るライブラリです。`send()` の API は [artnet-dmx](https://www.npmjs.com/package/artnet-dmx) と同じ形です。

- `new` の直後から送れます。ポートが開くまで、最新の 1 フレームを保持します。
- 書き込みはウィジェットが前のフレームを受け取るまで待ち、その間に送ったフレームは合流します。ウィジェットの出力より速く送っても、Node 側にも OS 側にもフレームが溜まらず、出力が遅れていきません。`minIntervalMs` で送信間隔の下限も設定できます。
- 値を変えない静止シーンでも抜線を検出し（keep-alive）、自動で開き直せます。
- close 時のブラックアウト、型付きイベント、Promise を返す `open()` / `close()` / `changeOptions()` を備えています。
- CommonJS 形式で、型定義付きです。ES Modules からも名前付き import で使えます。

**対応機種**

- ENTTEC DMX USB Pro。
- DMX USB Pro の API（ラベル 6「Output Only Send DMX Packet Request」）を実装したほかのウィジェットでも動くはずですが、動作を確認しているのは DMX USB Pro だけです。使う出力は 1 系統目（universe 0）だけです。
- **非対応:** ENTTEC Open DMX USB。プロセッサを持たず、DMX のタイミングを PC 側で作る方式のため、USB Pro の API とは別物です。

## 目次

- [インストール](#インストール)
- [クイックスタート](#クイックスタート)
- [ポートの探し方](#ポートの探し方)
- [オプション](#オプション)
- [API](#api)
- [イベント](#イベント)
- [送信の挙動](#送信の挙動)
- [keep-alive と抜線の検出](#keep-alive-と抜線の検出)
- [自動再接続](#自動再接続)
- [close とブラックアウト](#close-とブラックアウト)
- [Electron](#electron)
- [artnet-dmx との違い](#artnet-dmx-との違い)
- [TypeScript](#typescript)
- [プロトコルの補足](#プロトコルの補足)
- [トラブルシューティング](#トラブルシューティング)
- [ライセンスと変更履歴](#ライセンスと変更履歴)

## インストール

```sh
npm install usbpro-dmx serialport
```

- Node.js 22 以上が必要です。
- [serialport](https://www.npmjs.com/package/serialport) の 12 または 13 を peerDependency としています。usbpro-dmx と一緒にインストールしてください。

## クイックスタート

```js
import { SendStatus, UsbProDMX } from "usbpro-dmx";

const dmx = new UsbProDMX({ path: "/dev/tty.usbserial-EN123456" });

// error リスナーは必ず付ける。リスナーがないと、error イベント
// （ポートを開けなかったときなど）が例外になり、プロセスが落ちる。
dmx.on("error", (error) => {
  console.error(error);
});

const data = new Uint8Array(512);
data[0] = 255; // ch1
data[5] = 255; // ch6

// ポートが開くのを待たなくてよい。最新のフレームを保持し、開いたらすぐ書き込む。
dmx.send({
  data,
  callback: (status, message) => {
    if (status === SendStatus.error) console.error(message);
  },
});
```

CommonJS でも同じように使えます。

```js
const { UsbProDMX } = require("usbpro-dmx");
```

ほかの例は [`examples/`](https://github.com/k28mrn/usbpro-dmx/tree/main/examples) にあります。`list.mjs`（ポートを探す）、`basic.mjs`（ch をフェードする）、`reconnect.mjs`（自動再接続）、`hardware-check.mjs`（実機での対話式の確認）です。

## ポートの探し方

```js
import { UsbProDMX } from "usbpro-dmx";

console.table(await UsbProDMX.list());
```

DMX USB Pro は FTDI のチップを使っているため、`vendorId` が `0403`、`productId` が `6001` で見えます。ほかの FTDI 製アダプタも同じ ID なので、ウィジェットはシリアル番号で選んでください。

```js
const ports = await UsbProDMX.list();
// Windows では FTDI のシリアル番号の末尾に "A" などの文字が付くことがある。
const port = ports.find((p) => p.serialNumber?.startsWith("EN123456"));
if (!port) throw new Error("DMX USB Pro が見つからない");

const dmx = new UsbProDMX({ path: port.path });
```

| OS | パスの例 | 補足 |
|---|---|---|
| macOS | `/dev/tty.usbserial-EN123456` | `list()` は `tty.*` のパスを返します。同じデバイスの `/dev/cu.*` でも開けます。 |
| Linux | `/dev/ttyUSB0` | 挿し直すと番号が変わることがあります。変わらない `/dev/serial/by-id/usb-ENTTEC_DMX_USB_PRO_EN123456-if00-port0` を使ってください。 |
| Windows | `COM3` | デバイスマネージャーの「ポート (COM と LPT)」で確認できます。 |

## オプション

```js
const dmx = new UsbProDMX({
  path: "/dev/tty.usbserial-EN123456",
  autoOpen: true,
  minIntervalMs: 0,
  keepAliveMs: 1000,
  writeTimeoutMs: 2000,
  reconnect: false,
  blackoutOnClose: false,
});
```

| オプション | 型 | 既定値 | 説明 |
|---|---|---|---|
| `path` | `string` | `""` | シリアルポートのパス。空のあいだは何も開きません。 |
| `baudRate` | `number` | `250000` | serialport に渡す値。ダミー値です（[プロトコルの補足](#プロトコルの補足)を参照）。 |
| `autoOpen` | `boolean` | `true` | `path` があれば自動で開きます。 |
| `minIntervalMs` | `number` | `0` | 書き込みを始める間隔の下限（ms）。`0` で間引きなし。書き込みは自動でウィジェットのペースに合うので、送信の頻度をさらに抑えたいときだけ使います。 |
| `keepAliveMs` | `number` | `1000` | 書き込みがこの時間（ms）なければ最後のフレームを書き直し、抜線を検出します。`0` で無効。 |
| `writeTimeoutMs` | `number` | `2000` | 書き込み（続く drain を含む）がこの時間（ms）以内に完了も失敗もしなければ、ポートを失ったとみなします。`0` で無効。 |
| `reconnect` | `boolean \| ReconnectOptions` | `false` | 予期しない切断のあと、同じパスを開き直します。`true` で下の既定値を使います。 |
| `blackoutOnClose` | `boolean` | `false` | `close({ blackout })` の既定値。 |

`ReconnectOptions`:

| オプション | 既定値 | 説明 |
|---|---|---|
| `initialDelayMs` | `500` | 最初の試行までの待ち時間（ms）。1〜2147483647。 |
| `maxDelayMs` | `max(5000, initialDelayMs)` | 待ち時間の上限（ms）。`initialDelayMs`〜2147483647。`initialDelayMs` より小さい値は `RangeError` になります。 |
| `factor` | `2` | 試行が失敗するたびに待ち時間に掛ける倍率。1 以上。 |
| `maxAttempts` | `Infinity` | 連続で失敗したら諦める回数。諦めると `error` イベントを出します。開き直したポートを安定する前に失った場合も、失敗した試行として数えます（[自動再接続](#自動再接続)を参照）。1 以上の整数か `Infinity`。 |

不正な値を渡すと、コンストラクタと `changeOptions()` が `TypeError`（型の誤り）または `RangeError`（範囲外）を同期で投げます。値が `undefined` のキーは無視します。

- `baudRate` は正の整数です。
- `minIntervalMs`、`keepAliveMs`、`writeTimeoutMs` は 0〜2147483647 の有限の数です。2147483647 は `setTimeout` が受け付ける最大の待ち時間で、`initialDelayMs` と `maxDelayMs` の上限も同じです。

**時間上限とイベントループの停止。** Node.js は、期限の来たタイマーを I/O の結果より先に処理します。利用者のコードの長い同期処理のせいで、完了していた操作が時間切れにならないように、usbpro-dmx の時間上限（`writeTimeoutMs`、`close()` の `timeoutMs`、OS の open の 5 秒、OS の close の 2 秒）はすべて、その間に完了した I/O の結果をイベントループが届け終えてから判定します。書き込みとその drain、`close()` のフラッシュでは、その時点で手順が進んでいた（書き込みか drain が完了していた）場合、残りの手順に上限をかけ直します。drain は書き込みの完了を届けてから始まる別の I/O なので、そうしないと止まっていた間に完了した書き込みを時間切れにしてしまうためです。イベントループを止めると時間切れの判定が遅れることはありますが、止めただけで時間切れになることはありません。

## API

### `new UsbProDMX(options?: OptionsProps)`

インスタンスを作ります。`autoOpen` が `true` で `path` があれば、すぐに開き始めます。結果は `open` イベントか `error` イベントで通知します。

### `dmx.send(props: SendProps): void`

```ts
send(props: SendProps): void;

interface SendProps {
  universe?: number;
  data: Uint8Array;
  callback?: SendCallback;
}
type SendCallback = (status: SendStatus, message?: string, error?: Error) => void;
```

フレームを送ります。`data[0]` が ch1 です。callback は必ず 1 回、常に非同期で、`"success"` / `"noChange"` / `"error"` のいずれかで呼ばれます。`send()` は例外を投げず、イベントも出しません。詳しくは[送信の挙動](#送信の挙動)を参照してください。

### `dmx.open(): Promise<void>`

ポートを開きます。開いたら resolve します。失敗すると `UsbProDMXError` で reject し、`error` イベントは出しません（例外は下記の 1 つだけです）。

- `ERR_NO_PATH`: `path` が空。
- `ERR_OPEN_FAILED`: シリアルポートを開けなかった。または OS が 5 秒以内に開き終えなかった（このときの `cause` は `name` が `"TimeoutError"` の `Error`）。その後に開けたポートはすぐに閉じます。閉じるまでの短い間はそのポートがロックを持つので、上限の直後の `open()` が 1 回「locked」（`Cannot lock port`）で失敗することがあります。少し待ってから開き直してください。
- `ERR_CANCELED`: open が終わる前に `close()` か `changeOptions()` が呼ばれた。その後 open が失敗した場合も、こちらになります。
- `ERR_RECONNECT_FAILED`: 待っていた再接続が断念された。

状態ごとの動き:

- 開いているとき: すぐに resolve します。
- 開いている途中: 同じ Promise を返します。その open をコンストラクタ（`autoOpen`）か `changeOptions()` が始めていた場合、失敗は両方の経路で通知します。受け取った Promise が reject **し、さらに** `error` イベントも出ます。自動の open は必ず `error` で通知するためです。
- 閉じている途中: close が終わってから開きます。
- 再接続中: 次の試行が成功したら resolve します。
- open の失敗は、`reconnect` が有効でも再試行しません。

**`open()` が返す Promise は、必ず `await` するか `catch` してください。** `close()` や `changeOptions()` で取り消されると `ERR_CANCELED` で reject し、処理されない reject は既定でプロセスを終了させます。コンストラクタの自動 open と、`changeOptions()` の中での開き直しは、ライブラリが Promise を処理しているので対象外です。対象は `open()` から受け取った Promise だけです。

```js
const dmx = new UsbProDMX({ path: "COM3", autoOpen: false });
try {
  await dmx.open();
} catch (error) {
  console.error(error); // ERR_OPEN_FAILED、ERR_CANCELED など
}
```

### `dmx.close(callback?)` / `dmx.close(options, callback?)`

```ts
close(callback?: CloseCallback): Promise<void>;
close(options: CloseOptions, callback?: CloseCallback): Promise<void>;

interface CloseOptions {
  blackout?: boolean;
  timeoutMs?: number;
}
type CloseCallback = (error?: Error | null) => void;
```

受け付け済みのフレームを書き切り、必要なら全 0 のフレームを書き、ドライバのバッファが空になるのを待ってからポートを閉じます。

- Promise は必ず resolve し、reject しません。callback は成功で `null`、失敗でそのエラーを受け取ります。callback がないときの失敗は `error` イベントで通知します。1 つの close を複数の呼び出しで共有した場合、callback はそれぞれエラーを受け取りますが、`error` イベントは 1 回の失敗につき最大 1 回です。
- `blackout`: 閉じる前に全 0 のフレームを書きます。既定値は `blackoutOnClose` オプションです。
- `timeoutMs`: 書き切り・ブラックアウト・drain 全体の上限（ms、既定 `1000`）。書き切りの途中で利用者のコードがイベントループを止めた場合は、上限をかけ直すことがあります（[時間上限とイベントループの停止](#オプション)を参照）。超えると、残っている `send()` の callback は `ERR_CANCELED` を受け取り、ポートはそのまま閉じ、close は `ERR_CLOSE_TIMEOUT` の失敗として通知します（Promise は resolve します）。続く OS の close も失敗した場合は、その `ERR_CLOSE_FAILED` が `cause` に入ります。0 以上の有限の数でない値は無視し、2147483647 を超える値は 2147483647 に丸めます。
- OS がポートを 2 秒以内に閉じ終えなければ、`ERR_CLOSE_FAILED` で完了します。
- 開いている途中: open を取り消します。`open` / `close` イベントは出さず、待っている `open()` は `ERR_CANCELED` で reject します。OS がまだポートを開いている最中なら close はそれを待ちますが、待つのは open の上限の 5 秒までです。
- 再接続中: 再接続を止めます。`close` イベントは切断時に出しているので、もう一度は出しません。
- 閉じている途中: 進行中の close の完了を待ちます。`blackout: true` は採用します（[close とブラックアウト](#close-とブラックアウト)を参照）。あとから渡した `timeoutMs` は無視します。
- 閉じているとき: すぐに resolve します。
- resolve した時点でタイマーは残っておらず、同じパスをすぐに開き直せます。

### `dmx.changeOptions(options: OptionsProps): Promise<void>`

`options` を現在のオプションにマージし（`reconnect` は丸ごと置き換え）、今のポートを閉じます。`autoOpen` が `true` で `path` があれば、新しいオプションで開き直します。

- 閉じるときは、変更前の `blackoutOnClose` に従います。
- Promise は、ポートを閉じ、必要なら開き直し終えてから resolve します。reject はしません。閉じる・開き直すことの失敗は `error` イベントで通知します。
- 不正なオプションは同期で例外を投げ、インスタンスは変わりません。
- `dmx.path` はすぐに新しいパスを返します。

### ゲッター

| ゲッター | 型 | 説明 |
|---|---|---|
| `dmx.state` | `PortState` | `"closed"` / `"opening"` / `"open"` / `"closing"` / `"reconnecting"` のいずれか。 |
| `dmx.isOpen` | `boolean` | `state` が `"open"` のとき `true`。 |
| `dmx.path` | `string` | 現在の `path` オプション。 |

### `UsbProDMX.list(): Promise<PortInfo[]>`

シリアルポートを列挙します。serialport の `SerialPort.list()` と同じ結果（`path`、`manufacturer`、`serialNumber`、`pnpId`、`locationId`、`productId`、`vendorId`）を返します。

`open` / `close` / `changeOptions` はインスタンスに束縛済みなので、関数として取り出して渡せます。`send` は artnet-dmx と同じく通常のメソッドです。

```js
const { close } = dmx;
process.once("SIGTERM", () => close({ blackout: true }));
```

### エラー

エラーはすべて `UsbProDMXError` で、`code`（`ErrorCode` を参照）と、必要に応じて `cause` を持ちます。

| `code` | `ErrorCode` のキー | 通知される場所 |
|---|---|---|
| `ERR_NO_PATH` | `noPath` | `path` なしの `open()` |
| `ERR_OPEN_FAILED` | `openFailed` | `open()`、自動 open と `changeOptions()` の `error` イベント。開いている途中に保持したフレームの callback。試行が失敗したあとの `reconnecting` イベントの `error` |
| `ERR_NOT_OPEN` | `notOpen` | 閉じている・閉じている途中・再接続中の `send()` の callback |
| `ERR_INVALID_DATA` | `invalidData` | `data` が 1〜512 バイトの `Uint8Array` でない、または引数の読み取りが例外を投げた（例外を投げる getter など）`send()` の callback |
| `ERR_INVALID_UNIVERSE` | `invalidUniverse` | `universe` が 0 でない `send()` の callback |
| `ERR_DISCONNECTED` | `disconnected` | ポートを失ったときに書き込み中だったフレームの callback、`close` イベントの `error` |
| `ERR_CANCELED` | `canceled` | `close()` や `changeOptions()` で中断された `open()` と保持中の `send()` の callback。`close()` のタイムアウトまでに書けなかったフレーム |
| `ERR_RECONNECT_FAILED` | `reconnectFailed` | 再接続が `maxAttempts` 回失敗したときの `error` イベントと、再接続を待っていた `open()` |
| `ERR_CLOSE_FAILED` | `closeFailed` | `close()` の callback。callback がなければ `error` イベント（OS の close が 2 秒を超えた場合も含む） |
| `ERR_CLOSE_TIMEOUT` | `closeTimeout` | `close()` の callback。callback がなければ `error` イベント（`changeOptions()` の中の close も含む）。書き切り・ブラックアウト・drain が `timeoutMs` 以内に終わらず、ポートをそのまま閉じた。どこまで進んだかは区別しない（フレームは書けていて drain だけが遅れた場合も含む） |

```js
import { ErrorCode, SendStatus, UsbProDMXError } from "usbpro-dmx";

dmx.send({
  data,
  callback: (status, message, error) => {
    if (error instanceof UsbProDMXError && error.code === ErrorCode.notOpen) {
      // ポートが閉じているか、再接続中。
    } else if (status === SendStatus.error) {
      console.error(message);
    }
  },
});
```

## イベント

```js
dmx.on("open", ({ reconnected }) => {});
dmx.on("close", ({ disconnected, willReconnect, error }) => {});
dmx.on("reconnecting", ({ attempt, delayMs, error }) => {});
dmx.on("error", (error) => {});
```

| イベント | 引数 | 発火するとき |
|---|---|---|
| `open` | `{ reconnected: boolean }` | open 状態に入ったとき。自動再接続で開いたときは `reconnected` が `true`。 |
| `close` | `{ disconnected: boolean, willReconnect: boolean, error?: Error }` | open 状態を抜けたとき（`open` 1 回につき 1 回）。抜線などでポートを失ったときは `disconnected` が `true`。 |
| `reconnecting` | `{ attempt: number, delayMs: number, error: Error }` | 再接続の試行を予約したとき。`attempt` は 1 から数えます。 |
| `error` | `Error` | 下の表に挙げた場合だけ。 |

`open` と `close` は必ず交互に出ます（最初は `open`）。

結果の通知経路:

| 操作 | 成功 | 失敗 |
|---|---|---|
| 自動 open（コンストラクタ） | `open` イベント | `error` イベント |
| `open()` | resolve | reject（`error` イベントは出ない。ただし自動 open や `changeOptions()` の開き直しを共有した場合は出る） |
| `close()` | resolve、`callback(null)` | `callback(error)`。callback がなければ `error` イベント。Promise は resolve する |
| `changeOptions()` | resolve（`close` と `open` イベント） | 閉じる・開き直すことの失敗は `error` イベント。Promise は resolve する |
| `send()` | callback に `success` か `noChange` | callback に `error` だけ（例外もイベントもない） |
| ポートの喪失（抜線） | | `disconnected: true` の `close` イベント（`error` ではない） |
| 再接続の断念 | | `error` イベント（`ERR_RECONNECT_FAILED`） |

現場の運用では抜線は起こり得ることなので、`close` だけで通知します。それでも `error` リスナーは必ず付けてください。パスの間違いやポートの使用中で自動 open に失敗すると、`error` イベントが出ます。

## 送信の挙動

- **データ。** 1〜512 バイトの `Uint8Array`（`Buffer` も可）。`data[0]` が ch1 です。通常の配列（`number[]`）は `ERR_INVALID_DATA` になります。データはコピーするので、同じバッファを書き換えて送り続けてかまいません。
- **短いフレーム。** 24ch に満たないフレームは、ウィジェットが受け付ける最小の 24ch まで 0 で埋めます。送るのはフレームに含まれる ch だけです。
- **universe。** `0`（既定値）だけです。DMX USB Pro の出力は 1 系統なので、ほかの値は `ERR_INVALID_UNIVERSE` になります。
- **`noChange`。** 0 埋めしたあとのフレームが最後に受け付けたフレームと同じなら、何も書かずに callback に `noChange` を返します。「最後に受け付けたフレーム」は、書き込み待ち・書き込み中・書き込み済みのうち最も新しいものです。ポートを閉じるとリセットされるので、`open()` や `changeOptions()` のあとの最初のフレームは必ず書き込みます。自動再接続では最新のフレームを復元し、それを比較の基準として引き継ぎます。
- **合流と `success`。** 書き込みは同時に 1 つだけです。1 回の書き込みは、フレームを OS に渡し、OS のドライバがそれをウィジェットへ送り終える（drain）まで続きます。書き込み中に送ったフレームは書き込み待ちのフレームを置き換え、置き換えられたフレームの callback は、置き換えたフレームと一緒に完了します。つまり `success` は「そのフレーム、またはそれを置き換えた新しいフレームが書き込まれ、ドライバがウィジェットへ送り終えた」ことを意味します。灯体が変化したことまでは保証しません。
- **ウィジェットのペースに合わせる。** DMX USB Pro が DMX を出力する頻度には上限があります（512ch で毎秒 40 フレーム前後）。ドライバが送り終えるのを待たずに次を書くと、それより速く送ったフレームは OS のバッファに溜まり、出力が数秒単位で遅れていきます。usbpro-dmx は drain を待ってから次を書くので、書き込みは自動でウィジェットのペースに合い、その間に送ったフレームは最新の 1 枚に合流します。このため、`success` が返るまでにはウィジェットの出力 1 周期ほど（512ch で数十 ms）かかります。drain は libuv のスレッドプールで待つので、送り続けている間は、開いているポート 1 つにつきスレッドプールのスレッドを 1 本ほぼ使い続けます（スレッドプールは既定で 4 本）。ファイルや DNS の処理が多いアプリで足りなくなる場合は、環境変数 `UV_THREADPOOL_SIZE` で増やしてください。
- **`minIntervalMs`。** 書き込みを始める間隔の下限です。最初のフレームはすぐに書きます。間隔内に送ったフレームは合流し、最も新しいものを間隔の終わりに必ず書きます。ウィジェットのペースに合わせるためには不要で、送信の頻度をさらに抑えたいときだけ使います。
- **callback は常に非同期。** 検証エラーや `noChange` も含め、callback は必ず 1 回、後続のマイクロタスクで呼ばれます。
- **状態ごとの扱い。**

| 状態 | `send()` |
|---|---|
| `opening` | 最新のフレームを保持し、開いたら書き込みます。callback はそのときに完了します（失敗時は `ERR_OPEN_FAILED` / `ERR_CANCELED`）。 |
| `open` | 書き込みます。書き込み中なら書き込み待ちのフレームと合流します。 |
| `closing` | `ERR_NOT_OPEN` になります。ただし `close()` のあとに `open()` を呼んでいれば保持します。 |
| `reconnecting` | callback はすぐに `ERR_NOT_OPEN` になりますが、フレームは保持し、再接続後に書き込みます。 |
| `closed` | `ERR_NOT_OPEN` になります（メッセージは `"Port is not open."`）。 |

- **書き込みの失敗。** 書き込みや drain の失敗と、`writeTimeoutMs` 以内に完了しない書き込みは、ポートの喪失とみなします。書き込み中と書き込み待ちのフレームの callback は `ERR_DISCONNECTED` を受け取り、続いて `disconnected: true` の `close` イベントが出ます。

## keep-alive と抜線の検出

DMX USB Pro は最後のフレームを自分で出し続けるので、静止シーンでは書き込みが発生しません。書き込みがなければ、ウィジェットを抜かれても気づけません。そこで usbpro-dmx は、open 中に `keepAliveMs`（既定 1000ms）のあいだ書き込みがなければ、最後のフレームを書き直します。この書き込みが失敗するとポートを失ったとみなし、`disconnected: true` の `close` イベントを出します。

- 静止シーンでは、抜線をおよそ `keepAliveMs` 以内に検出します。送り続けているときは、次の書き込みで検出します。
- keep-alive の書き込みは内部の処理です。callback はなく、`noChange` の判定にも影響しません。
- 最初のフレームを送るまでは何も書きません。ライブラリが勝手に 0 を出すことはありません。
- 間隔は `max(keepAliveMs, minIntervalMs)` です。512ch のフレームを毎秒書いても 518 バイト/秒です。
- タイマーは `unref()` しているので、プロセスの終了を妨げません。
- keep-alive を含むすべての書き込みは、`writeTimeoutMs`（既定 2000ms）でも監視します。上限は書き込みとそれに続く drain の合計にかかります。ドライバによっては、抜線後の書き込みや drain が完了も失敗もしないことがあります。そうした書き込みは `writeTimeoutMs` 後にポートの喪失とみなし、`disconnected: true` の `close` イベントを出します。その `error`（`ERR_DISCONNECTED`）の `cause` は `name` が `"TimeoutError"` の Error（message は `Write did not complete within 2000 ms`）で、serialport のエラーが `cause` になる書き込み失敗と区別できます。止まっていた書き込みがあとで完了しても無視します。close の途中は監視せず、`close()` の `timeoutMs` に任せます。`writeTimeoutMs: 0` で無効になります。
- `keepAliveMs: 0` で無効になります。その場合、抜線に気づくのは次に実際に書き込みが発生したときです。同じデータを送り直しても `noChange` で何も書かないので、気づけません。

## 自動再接続

既定では無効です。`reconnect: true` か `ReconnectOptions` を渡すと有効になります。

```js
const dmx = new UsbProDMX({
  path: "/dev/serial/by-id/usb-ENTTEC_DMX_USB_PRO_EN123456-if00-port0",
  reconnect: true, // または { initialDelayMs: 500, maxDelayMs: 5000, factor: 2, maxAttempts: Infinity }
});

dmx.on("close", ({ disconnected, willReconnect }) => {
  if (disconnected) console.log(willReconnect ? "切断、再接続中" : "切断");
});
dmx.on("reconnecting", ({ attempt, delayMs }) => {
  console.log(`${delayMs}ms 後に ${attempt} 回目の再接続`);
});
dmx.on("open", ({ reconnected }) => {
  if (reconnected) console.log("再接続した");
});
// maxAttempts に達すると ERR_RECONNECT_FAILED がここに届く。
dmx.on("error", (error) => console.error(error));
```

- 再試行するのは、一度開いた接続を予期せず失ったときだけです。open の失敗は再試行しないので、パスの間違いはすぐに分かります。
- 5 秒以内に開き終えなかった試行は、失敗した試行として数えます。
- 同じパスを 500、1000、2000、4000、5000、5000、…ms の間隔で開き直します（`min(maxDelayMs, initialDelayMs * factor ** (attempt - 1))`）。
- 試行回数と間隔が最初に戻るのは、開き直したポートが安定してからです。安定とは、そのポートで書き込み（復元したフレーム、新しいフレーム、keep-alive のいずれか）が成功するか、失わずに `maxDelayMs` だけ開いたままになることです。`maxDelayMs` が過ぎた時点で書き込みの途中なら、その書き込みの結果で決めます。成功すれば安定、喪失（`writeTimeoutMs` によるものを含む）に終われば安定していません。安定する前に失うと失敗した試行として数え、次の間隔も延びていきます。開けても書き込めないポートを、`initialDelayMs` 間隔で延々と開き直し続けることはありません。
- イベントは `close { disconnected: true, willReconnect: true }`、`reconnecting { attempt: 1, delayMs: 500 }`、`reconnecting { attempt: 2, ... }`、…、最後に `open { reconnected: true }` の順に出ます。
- 再接続すると、最新のフレームを自動で書き込みます。切断した時点のフレームか、再接続中に送った最も新しいフレームです。
- 再接続中の `send()` の callback は `ERR_NOT_OPEN` になりますが、フレームは復元用に保持します。
- 再接続中に呼んだ `open()` は、次の試行が成功したときに resolve します。
- `maxAttempts` 回続けて失敗すると、`error` イベント（`ERR_RECONNECT_FAILED`、最後のエラーが `cause`）を出し、状態は `closed` になります。最後の失敗が「開き直したポートを安定する前に失った」場合は、その喪失の `close` イベントが `willReconnect: false` になり、続いて `error` イベントが出ます。この `close` イベントのリスナーの中で `open()`・`close()`・`changeOptions()` のどれかを呼ぶと、利用者が引き継いだものとして `error` イベントは出しません。
- 再接続が終わるまで、ポートを失った時点の `reconnect` の設定を使います。
- `close()` と `changeOptions()` は再接続を止めます。`close` イベントのリスナーの中で `close()` を呼ぶと、最初の試行は予約されません。

注意:

- Linux では、挿し直すと `/dev/ttyUSB0` が `/dev/ttyUSB1` になることがあります。`/dev/serial/by-id/...` のパスを使ってください。
- `reconnect` を有効にしたインスタンスは、`close()` を呼ぶまで再試行を続けます。使い終わったら必ず閉じてください。捨てたインスタンスが裏でポートを開き直し、新しいインスタンスとポートを奪い合うことがあります。再試行のタイマーは、プロセスの終了も妨げます。

## close とブラックアウト

DMX USB Pro は、ポートを閉じたあとも、プロセスが終了したあとも、USB の給電がある限り最後のフレームを出し続けます。閉じるだけでは灯体は消えません。消すにはブラックアウトを指定します。

```js
await dmx.close({ blackout: true });
```

- 受け付け済みのフレーム → 全 0 のフレーム → drain → close の順に行います。close の前までの上限は `timeoutMs`（既定 1000ms）です。超えるとブラックアウトが済んでいなくてもポートを閉じ、close は `ERR_CLOSE_TIMEOUT` を通知します。
- 全 0 のフレームの ch 数は、直前のフレームと同じです（まだ送っていなければ 512）。直前のフレームがすでに全 0 なら書きません。
- ブラックアウトは open 中だけ行います。開いている途中や再接続中には行いません。
- `blackoutOnClose: true` で `close()` の既定になります。`close({ blackout: false })` で打ち消せますが、効くのはその呼び出しだけです。要求は OR でまとめる（次の項目）ので、判断の前に引数なしの `close()` や `changeOptions()` が続くと、そちらの既定値（`true`）でブラックアウトします。`changeOptions()` は変更前の `blackoutOnClose` に従います。
- あとから頼んだブラックアウトも採用します。全 0 のフレームを書くかどうかを決める前に、close の要求（`changeOptions()` の中の close も含む）のどれか 1 つでもブラックアウトを指定していれば書きます。`close(); close({ blackout: true })`、`changeOptions(); close({ blackout: true })`、`close(); open(); close({ blackout: true })` はどれもブラックアウトします。決めるのは受け付け済みのフレームを書き切った直後で、それより後に届いた要求は採用しません。
- `close()` の直前に `send()` したフレームも失われません。`close()` は受け付け済みのフレームを先に書き切ります。

ライブラリはプロセス終了時のフックを持ちません。終了する前にブラックアウトしてください。

```js
async function shutdown() {
  await dmx.close({ blackout: true });
  process.exit(0);
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
```

`process.on("exit")` のリスナーは I/O を待てないので、ブラックアウトはプロセスが終了処理に入る前に済ませる必要があります。

## Electron

usbpro-dmx は、レンダラーではなく**メインプロセス**（またはユーティリティプロセス）で使ってください。serialport は Node.js のネイティブモジュールです。レンダラーからは IPC でフレームを送ります。

```js
// メインプロセス
const { app, ipcMain } = require("electron");
const { UsbProDMX } = require("usbpro-dmx");

const dmx = new UsbProDMX({ path: "COM3" });
dmx.on("error", (error) => console.error(error));

ipcMain.on("dmx:send", (_event, data) => {
  dmx.send({ data: Uint8Array.from(data) });
});

// 終了前にブラックアウトする。
let quitting = false;
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  // app.quit() は次のタスクで呼ぶ。close() は（ポートを開いていないときなど）
  // すぐに resolve することがあり、before-quit の発火中に app.quit() を呼ぶと
  // アプリが終了しないことがある。
  dmx.close({ blackout: true }).then(() => setImmediate(() => app.quit()));
});
```

- バンドラーでは `serialport`（と usbpro-dmx）を external にし、ネイティブモジュールを `node_modules` から読み込ませてください。
- serialport のネイティブバイナリは asar アーカイブの外に置いてください（electron-builder なら `asarUnpack` など）。
- serialport は Node-API のビルド済みバイナリを同梱しており、通常はそのまま Electron で読み込めます。読み込めないときは [`@electron/rebuild`](https://github.com/electron/rebuild) でネイティブモジュールをビルドし直してください。

## artnet-dmx との違い

usbpro-dmx は artnet-dmx の API の形を保っているので、少しの変更で移行できます。

```diff
- import { ArtnetDMX } from "artnet-dmx";
- const dmx = new ArtnetDMX({ host: "192.168.0.100" });
+ import { UsbProDMX } from "usbpro-dmx";
+ const dmx = new UsbProDMX({ path: "/dev/tty.usbserial-EN123456" });
+ dmx.on("error", console.error);
  dmx.send({ data });
```

| 項目 | artnet-dmx | usbpro-dmx | 影響 |
|---|---|---|---|
| new 直後の send | 送れる | 送れる（open まで保持） | 同じ使い方 |
| `send({ universe, data, callback })` | | 同じ | 互換 |
| `SendStatus` | 3 値 | 同じ 3 値 | 互換 |
| callback の引数 | `(status, message?)` | 第 3 引数 `error?` を追加 | 上位互換 |
| callback のタイミング | 検証エラーと `noChange` は同期 | 常に非同期 | 挙動の差 |
| `universe` | 任意 | 0 以外はエラー | 挙動の差（出力が 1 系統） |
| データ長 | 512 固定 | 1〜512 | 上位互換 |
| 閉じているときの send | 何もせず return | callback にエラー | 挙動の差 |
| `noChange` の基準 | 前回の `send()` | 最後に受け付けたフレーム。開き直すとリセット | 意図的な差（バグ修正） |
| `changeOptions()` / `close()` | `void` を返す、束縛済み | reject しない Promise を返す、束縛済み | 上位互換 |
| `error` イベント | ソケットのエラー | open の失敗・close の失敗・再接続の断念。抜線は `close` イベント | 意味の差 |
| 型名 | `OptionsProps` / `SendProps` | 同じ名前（フィールドは別） | 名前は互換 |

## TypeScript

型定義を同梱しています。

- 値: `UsbProDMX`、`UsbProDMXError`、`SendStatus`、`PortState`、`ErrorCode`、`DEFAULT_BAUD_RATE`（`250000`）、`MAX_CHANNELS`（`512`）、`MIN_CHANNELS`（`24`）。
- 型: `OptionsProps`、`ReconnectOptions`、`SendProps`、`SendCallback`、`CloseOptions`、`CloseCallback`、`OpenEvent`、`CloseEvent`、`ReconnectingEvent`、`UsbProDMXEvents`、`PortInfo`。
- `SendStatus` / `PortState` / `ErrorCode` は、オブジェクトであると同時に、その値のユニオン型でもあります。
- 公開している型は serialport の型に依存しません。

`UsbProDMX` は `EventEmitter<UsbProDMXEvents>` を継承しているので、イベント名とリスナーの引数に型が付きます。`@types/node` 22 以上が必要です。

```ts
import {
  type CloseEvent,
  type SendCallback,
  SendStatus,
  UsbProDMX,
  UsbProDMXError,
} from "usbpro-dmx";

const dmx = new UsbProDMX({ path: "COM3", reconnect: { maxAttempts: 10 } });

dmx.on("close", (event: CloseEvent) => {
  if (event.disconnected) console.warn("抜線", event.error);
});

const onSent: SendCallback = (status, message, error) => {
  if (status === SendStatus.error && error instanceof UsbProDMXError) {
    console.error(error.code, message);
  }
};

dmx.send({ data: new Uint8Array(512), callback: onSent });
```

## プロトコルの補足

- フレームは DMX USB Pro API のラベル 6「Output Only Send DMX Packet Request」で送ります。形式は `7E 06 LEN_LSB LEN_MSB 00 <ch のデータ> E7` で、`LEN` は ch 数に DMX のスタートコード（常に `00`）の 1 を足した値です。
- 出力専用です。ウィジェットからは何も読まず、ウィジェットのパラメータ（ブレーク時間、MAB 時間、出力レート）も変えないので、ウィジェットに保存された設定で出力します。
- `baudRate` はダミー値です。ウィジェットは FTDI の USB 仮想 COM ポートで接続するため、ボーレートは USB 側では使われず、DMX の通信速度も変わりません（DMX の 250kbit/s はウィジェット自身が作ります）。`250000` はシリアル API の都合で渡しているだけで、変える必要はありません。
- 参考: [ENTTEC DMX USB Pro API（PDF）](https://cdn.enttec.com/pdf/assets/70304/70304_DMX_USB_PRO_API.pdf)。

## トラブルシューティング

**`Cannot lock port`、`Resource temporarily unavailable`、`Access denied` が出る**

ほかのプロセスか、別の `UsbProDMX` インスタンスがポートを開いています。

- ウィジェットを使うほかのアプリを終了してください。
- 同じパスで別のインスタンスを作る前に、`await dmx.close()` してください。
- `reconnect` を有効にしたインスタンスは、閉じるまでポートを開き直し続けます。使い終わったら閉じてください。
- 1 つのインスタンスへの呼び出し（`open()`、`close()`、`changeOptions()`）は順番に実行されるので、互いに衝突しません。

**Linux で `Permission denied` になる**

シリアルデバイスを所有するグループ（Debian / Ubuntu は `dialout`、Arch Linux は `uucp`）にユーザーを追加し、ログインし直してください。

```sh
sudo usermod -aG dialout "$USER"
```

挿し直しや再起動でも変わらない `/dev/serial/by-id/...` のパスを使ってください。

**`UsbProDMXError: Failed to open port ...` と `Emitted 'error' event on UsbProDMX instance at:` を出してプロセスが落ちる**

```text
UsbProDMXError: Failed to open port "/dev/tty.usbserial-EN123456": No such file or directory, cannot open /dev/tty.usbserial-EN123456
    at ...
Emitted 'error' event on UsbProDMX instance at:
    at ... {
  code: 'ERR_OPEN_FAILED',
```

`error` リスナーがない状態で `error` イベントが出たため、Node.js が例外として投げています。`error` リスナーを付けてください。`error` は、自動 open の失敗（パスの間違い、ポートの使用中）、`changeOptions()` で閉じる・開き直すことの失敗、callback なしの `close()` の失敗（`ERR_CLOSE_FAILED`、`ERR_CLOSE_TIMEOUT`）、再接続の断念（`ERR_RECONNECT_FAILED`）で出ます。どれだったかは出力の 1 行目で分かります。

**処理されない reject（`ERR_CANCELED`）でプロセスが終了する**

`open()` が返した Promise が `close()` か `changeOptions()` で取り消され、その reject を誰も処理していません。`open()` は `try` / `catch` の中で `await` するか、`.catch()` を付けてください。ポートが開いたことを知りたいだけなら、`open()` を呼ばずに `autoOpen` と `open` イベントを使う方法もあります。

**`send()` は `success` なのに灯体が光らない**

`success` は、ドライバがフレームをウィジェットへ送り終えたことしか意味しません。灯体の DMX アドレスとモードを確認し、ディマーとシャッターの ch を開けてください。`data[0]` が ch1 です。DMX ケーブルの配線も確認してください。

**Windows で COM ポートとして表示されない**

ウィジェットを仮想 COM ポート（VCP）としてインストールする必要があります。「ユニバーサル シリアル バス コントローラー」の下にしか表示されない場合は、FTDI ドライバの詳細設定で「Load VCP」を有効にし、挿し直してください。

## ライセンスと変更履歴

- ライセンス: [MIT](https://github.com/k28mrn/usbpro-dmx/blob/main/LICENSE) © 2026 K28
- 変更履歴: [CHANGELOG.md](https://github.com/k28mrn/usbpro-dmx/blob/main/CHANGELOG.md)
