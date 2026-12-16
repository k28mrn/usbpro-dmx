# usbpro-dmx 設計書

> 0.1.0 実装時の正本仕様（その後の変更として、書き込みが drain の完了を待つようになったことを反映済み）。将来のメンテナンス・artnet-dmx へのバックポート時に参照する。npm パッケージには含めない。


## A0. 主要判断

| 項目 | 決定 | 理由 |
|---|---|---|
| keep-alive | 既定 ON、1000ms | 静止シーンで write が出ず抜線に気づけないため。負荷は 518 B/s |
| 自動再接続 | 既定 OFF | 参照を捨てたインスタンスが裏で再試行し、新インスタンスとポートを奪い合う事故を防ぐ |
| 再接続方法 | 同一パスへの open 再試行。500ms → ×2 → 上限 5000ms、回数無制限 | 列挙ポーリングは macOS で `tty.*` / `cu.*` 不一致の恐れ |
| 再接続のバックオフのリセット | 開き直した接続が安定してから（書き込み 1 回成功、または喪失なしで `maxDelayMs` 経過の早い方。`maxDelayMs` の時点で書き込み中なら、その書き込みの結果で決める）。安定前の喪失は失敗した試行として数える | open は通るが書き込みが毎回失敗する状態で、`initialDelayMs` 間隔の再試行が無限に続くのを防ぐ（ユーザー選択） |
| 書き込みの完了 | write の後、`drain()` が完了した時点。それまで次の write を始めず、その間のフレームは合流する | write の callback は OS のバッファに入った時点で返る。0.1.1 まではそこで次を書いていたので、ウィジェットの出力レート（512ch で約 38fps）より速く送ると OS 側に溜まり、出力が数秒単位で遅れていった（実機の DMX USB Pro・macOS で、60fps を 20 秒送ると close に 10.7 秒。drain を待つと 53ms）。drain を待てば、出力レートの設定や ch 数によらず書き込みがウィジェットのペースに合う |
| minIntervalMs | 既定 0 | drain を待つので、間引かなくても Node 側・OS 側ともに 1 フレームに収まる。送信レートの上限を決めたいときだけのオプション |
| 追い越されたフレームの callback | 後続 write の結果で確定。`SendStatus` は 3 値のまま | artnet-dmx と callback 型を共用するため |
| callback | 常に非同期（queueMicrotask） | 再入による状態破壊を防ぐ |
| 抜線の通知 | `close` イベントのみ（`error` は出さない） | 抜線は通常運用の事象。`error` はリスナーなしでプロセスが落ちる |
| close() | 最後に受理したフレームを書き切ってから閉じる | 「消灯フレーム → close」が合流で捨てられる事故を防ぐ |
| あとから頼んだブラックアウト | 全 0 フレームを積むか判断する時点までに届いた close 要求（changeOptions の内部 close を含む）のどれかが blackout なら行う（OR）。判断後の要求は採用しない | `close(); close({blackout:true})` などで消灯が書かれない事故を防ぐ（ユーザー選択） |
| 共有した close の失敗 | 実際の close 失敗 1 回につき `error` イベントは最大 1 回。callback にはそれぞれ渡す | 同じ失敗の二重通知を防ぐ（ユーザー選択） |
| open の上限時間 | 内部定数 `OPEN_TIMEOUT_MS = 5000`。超えたら `ERR_OPEN_FAILED`（cause は `name: "TimeoutError"` の Error）。公開オプションにはしない | OS の open が返らないと `close()` も完了しないため（ユーザー選択） |
| 書き込みの監視タイマー | 公開オプション `writeTimeoutMs`（既定 2000、0 で無効）。上限は write とそれに続く drain の合計にかかる。超えたら接続の喪失（`ERR_DISCONNECTED`、cause は `name: "TimeoutError"`）として通常の喪失経路へ | 完了も失敗もしない write で `#inFlight` が残り、keep-alive・send callback・state が止まるのを防ぐ（ユーザー選択） |
| close のタイムアウト | フラッシュが `timeoutMs` を超えたらポートは強制的に閉じ、`ERR_CLOSE_TIMEOUT` を close の失敗として通知（Promise は resolve） | 消灯が書けなかった可能性を利用者が知れるようにする（ユーザー決定） |
| 時間上限の判定 | タイマーの発火では決めず、`setImmediate` で I/O のポーリングを 1 回挟んでから判定する（共通ヘルパー `startDeadline`。書き込みの監視・open の 5 秒・close の `timeoutMs`・OS close の 2 秒とそのポーリング）。書き込みの監視と close のフラッシュは、その間に write か drain が完了していたら残りの手順に上限をかけ直す（drain は write の完了が届いてから始まるので、やり直さないと誤判定する） | Node はループの各周回でタイマーを I/O より先に処理する。利用者の同期処理でループが上限より長く止まると、止まっている間に完了した I/O の callback より先にタイマーが発火し、成功した操作を時間切れと誤判定するため（レビュー指摘。実機で確認済み） |
| 型付きイベント | `extends EventEmitter<UsbProDMXEvents>` | 実行時コード増なし（@types/node 22 で利用可） |

## A1. 公開 API

### export（`src/index.ts`）
```ts
export { UsbProDMX } from "./usbpro-dmx";
export { ErrorCode, PortState, SendStatus } from "./enums";
export { UsbProDMXError } from "./errors";
export { DEFAULT_BAUD_RATE, MAX_CHANNELS, MIN_CHANNELS } from "./constants"; // 250000 / 512 / 24
export type {
	CloseCallback, CloseEvent, CloseOptions, OpenEvent, OptionsProps, PortInfo,
	ReconnectingEvent, ReconnectOptions, SendCallback, SendProps, UsbProDMXEvents,
} from "./types";
```

### enums / errors
```ts
export const SendStatus = { noChange: "noChange", success: "success", error: "error" } as const;
export const PortState = { closed: "closed", opening: "opening", open: "open", closing: "closing", reconnecting: "reconnecting" } as const;
export const ErrorCode = {
	noPath: "ERR_NO_PATH", openFailed: "ERR_OPEN_FAILED", notOpen: "ERR_NOT_OPEN",
	invalidData: "ERR_INVALID_DATA", invalidUniverse: "ERR_INVALID_UNIVERSE",
	disconnected: "ERR_DISCONNECTED", canceled: "ERR_CANCELED",
	reconnectFailed: "ERR_RECONNECT_FAILED", closeFailed: "ERR_CLOSE_FAILED",
	closeTimeout: "ERR_CLOSE_TIMEOUT",
} as const;
// それぞれ `export type X = (typeof X)[keyof typeof X]`
export class UsbProDMXError extends Error {
	readonly code: ErrorCode; // name は "UsbProDMXError"
	constructor(code: ErrorCode, message: string, options?: { cause?: unknown });
}
```
- message に cause の内容を含めるときは `cause.message`（Error でなければ `String(cause)`）を使い、先頭の `Error: ` は取り除く。serialport のメッセージは `Error: No such file ...` で始まるものがあり、`Failed to open port "...": Error: No such file ...` と二重になるため

### types
```ts
export interface ReconnectOptions {
	initialDelayMs?: number; // 500
	maxDelayMs?: number;     // 5000
	factor?: number;         // 2
	maxAttempts?: number;    // Infinity（連続失敗の上限）
}
export interface OptionsProps {
	path?: string;                          // ""
	baudRate?: number;                      // 250000（FTDI 仮想 COM のダミー値。JSDoc に明記）
	autoOpen?: boolean;                     // true
	minIntervalMs?: number;                 // 0
	keepAliveMs?: number;                   // 1000（0 で無効）
	writeTimeoutMs?: number;                // 2000（0 で無効）
	reconnect?: boolean | ReconnectOptions; // false
	blackoutOnClose?: boolean;              // false
}
export type SendCallback = (status: SendStatus, message?: string, error?: Error) => void;
export interface SendProps { universe?: number; data: Uint8Array; callback?: SendCallback; }
export interface CloseOptions { blackout?: boolean; timeoutMs?: number; } // timeoutMs 既定 1000
export type CloseCallback = (error?: Error | null) => void;               // 成功時は必ず null
export interface OpenEvent { reconnected: boolean; }
export interface CloseEvent { disconnected: boolean; willReconnect: boolean; error?: Error; }
export interface ReconnectingEvent { attempt: number; delayMs: number; error: Error; }
export interface UsbProDMXEvents {
	open: [event: OpenEvent];
	close: [event: CloseEvent];
	reconnecting: [event: ReconnectingEvent];
	error: [error: Error];
}
/** serialport の PortInfo と同形。公開型を peer の型に依存させないため自前定義 */
export interface PortInfo {
	path: string; manufacturer?: string; serialNumber?: string; pnpId?: string;
	locationId?: string; productId?: string; vendorId?: string;
}
```

### クラス
```ts
export declare class UsbProDMX extends EventEmitter<UsbProDMXEvents> {
	static list(): Promise<PortInfo[]>;   // SerialPort.list() の素通し
	constructor(options?: OptionsProps);  // 不正オプションは同期 throw
	get state(): PortState;
	get isOpen(): boolean;                // state === "open"
	get path(): string;
	open: () => Promise<void>;
	close: {
		(callback?: CloseCallback): Promise<void>;
		(options: CloseOptions, callback?: CloseCallback): Promise<void>;
	};
	changeOptions: (options: OptionsProps) => Promise<void>;
	send(props: SendProps): void;
}
```
- `open` / `close` / `changeOptions` はアロー関数プロパティ（束縛済み）、`send` はプロトタイプメソッド（artnet-dmx と同構成）
- `import { EventEmitter } from "node:events"`（named import）

### オプション検証（`src/options.ts`）
- `undefined` のキーは未指定扱い。`changeOptions` は現在値へマージ（`reconnect` は丸ごと置換）
- 不正値は `TypeError` / `RangeError` を同期 throw（SerialPort コンストラクタの throw 経路を塞ぐ）
  - path: string / baudRate: 正の整数 / minIntervalMs・keepAliveMs・writeTimeoutMs: 0〜2147483647 の有限数 / initialDelayMs: ≥1 / maxDelayMs: ≥initialDelayMs / factor: ≥1 / maxAttempts: ≥1 の整数 or Infinity

### メソッド・イベントの契約
| メソッド | 完了 | 失敗 |
|---|---|---|
| コンストラクタの自動 open | `open` イベント | `error` イベント |
| `open()` | resolve | reject（`error` は出さない。ただし自動 open・changeOptions の開き直しの途中に呼ぶと同じ Promise を共有するので、失敗は reject と `error` イベントの両方で通知される） |
| `close()` | Promise（reject しない）+ callback | callback の err（`ERR_CLOSE_FAILED` / `ERR_CLOSE_TIMEOUT`）。callback なしなら `error` イベント（共有した close の失敗は 1 回だけ） |
| `changeOptions()` | Promise（reject しない） | 再 open 失敗は `error` イベント |
| `send()` | callback（1 回、常に非同期） | callback のみ（throw / emit しない） |

| イベント | 発火条件 |
|---|---|
| `open` | open 状態に入ったとき |
| `close` | open 状態を抜けたとき（1 回だけ） |
| `reconnecting` | 再接続試行を予約するたび |
| `error` | 上表の経路 + 再接続断念（`ERR_RECONNECT_FAILED`）のみ |

## A2. 状態機械

状態: `closed` / `opening` / `open` / `closing` / `reconnecting`（試行中も reconnecting）

### 表 A: 公開メソッド × 状態
| 状態 | open() | close() | changeOptions() | send() |
|---|---|---|---|---|
| closed | opening へ（同期遷移） | 即 resolve、イベントなし | 適用。autoOpen かつ path ありなら opening へ | error `ERR_NOT_OPEN` |
| opening | 同じ Promise を返す | open を取り消す。`open`/`close` は出さずポートを閉じて closed。`open()` は `ERR_CANCELED` で reject | 取り消してから適用・開き直す | 最新 1 フレームを保持（callback も保持） |
| open | 即 resolve | closing（同期）→ フラッシュ →（blackout）→ drain → OS close → closed、`close` emit | close と同じ手順の後に開き直す（`close` → `open`） | パイプラインへ |
| closing | close 完了後に open（待ち行列） | 進行中の close を共有（blackout は判断前なら採用、timeoutMs は無視） | close 完了後に実行 | 後ろに open が積まれていれば保持、なければ error |
| reconnecting | 次の再接続成功で resolve、停止時は reject | 再接続を止めて closed（`close` は切断時に emit 済みなので出さない） | 再接続を止めて適用し通常 open | フレームは保持、callback は即 error `ERR_NOT_OPEN` |

### 表 B: 内部イベント × 状態
| 状態 | 事象 | 遷移 | emit |
|---|---|---|---|
| opening | open 成功 | open | `open {reconnected:false}`、保持フレームを書く |
| opening | open 失敗 | closed | メソッド契約どおり。保持中 callback は error `ERR_OPEN_FAILED` |
| open | ポート喪失（write 失敗 / port の close・error） | 再接続有効→reconnecting、無効→closed | `close {disconnected:true, willReconnect, error}`、続けて `reconnecting {attempt:1}` |
| open（再接続直後で未安定） | ポート喪失 | 残りあり→reconnecting、上限到達→closed | 残りあり: `close {disconnected:true, willReconnect:true}`、続けて `reconnecting {attempt:n+1}`（前回の続き）。上限到達: `close {disconnected:true, willReconnect:false}`、続けて `error`（`ERR_RECONNECT_FAILED`。`close` リスナーが `open()` / `close()` / `changeOptions()` を呼んだら出さない） |
| reconnecting | 試行成功 | open | `open {reconnected:true}`、最新フレームを自動で書く。安定するまで試行回数とバックオフを保持 |
| reconnecting | 試行失敗（残りあり） | reconnecting | `reconnecting {attempt:n+1, delayMs, error}` |
| reconnecting | 試行失敗（上限到達） | closed | `error`（`ERR_RECONNECT_FAILED`、cause 付き） |
| closing | フラッシュ中に喪失 | closing 続行 → closed | `close {disconnected:false, willReconnect:false, error}` |

### 不変条件
- I1: `open` と `close` は必ず交互（open が先）
- I2: send callback は必ず 1 回、非同期
- I3: 状態更新をすべて終えてから emit / callback
- I4: `close()` resolve 後はタイマーが残らず、同じパスを即 open できる

### 内部構成（推奨）
ライフサイクル操作（open / close / changeOptions / 再接続試行 / 喪失ポートの後始末）は 1 本の Promise チェーンで直列実行。
```ts
#state: PortState = "closed";
#route: "reject" | "hold" | "conn" | "retain" = "reject"; // send の行き先
#conn: Connection | null = null;       // open 状態のときだけ非 null
#held: { frame: Uint8Array; callbacks: SendCallback[] } | null = null;
#epoch = 0;                            // close() / changeOptions() 呼び出しごとに ++
#chain: Promise<void> = Promise.resolve();
#queued: "open" | "close" | null = null;
#openP: Promise<void> | null = null;
#closeP: Promise<Error | null> | null = null;
#rc: { attempt: number; timer: NodeJS.Timeout | null; waiters: Deferred[] } | null = null;
```
**呼び出し時に同期で行うこと**
- `open()`: path 空→reject `ERR_NO_PATH` / `#queued==="open"`→`#openP` / 待ち行列空で open→resolve、reconnecting→waiter / それ以外は `#route="hold"`、closed なら `#state="opening"`、epoch を控えて `#runOpen(epoch)` を積む
- `close()`: `#epoch++`、`#held` 破棄（callback は `ERR_CANCELED`）、再接続タイマー停止、waiter reject、blackout 指定なら対象接続（`#conn ?? #closingConn`）に `requestBlackout()`、`#route="reject"` / `#queued==="close"`→`#closeP` 共有（2 回目の timeoutMs は無視）/ 待ち行列空で closed→即 resolve / open・reconnecting なら `#state="closing"` にして `#runClose` を積む
  - close の結果は共有 Promise の同じ Error。callback なしの通知は `#emitCloseError` が WeakSet で重複を除き、1 回の失敗につき `error` は最大 1 回（changeOptions の内部 close も同じ経路）
- `changeOptions()`: 検証（同期 throw）、旧 `blackoutOnClose` を控えて `#options` 即更新 → `#epoch++`、`#held` 破棄、再接続停止、旧 `blackoutOnClose` なら対象接続に `requestBlackout()` → 開き直すなら `#route="hold"` さもなくば `"reject"` → `#runClose`→`#runOpen(epoch)` を積む（戻り値は reject しない。`#openP` には reject し得る内部 Promise を入れ、握りつぶすのは戻り値側だけ）

**キューで実行すること**

`#enqueue(task, kind)` は task に完了関数 `finish` を渡す。`finish()` は、その操作が `#queued` の持ち主のままなら `#queued` / `#openP` / `#closeP` を消す（新しい操作に置き換わっていれば何もしない）。task は結果が確定した時点で、ユーザーコード（callback・リスナー）が走る前に `finish()` を呼ぶ。Promise チェーンの `settle` でも `finish()` を呼ぶが、これは取り消し経路など `finish()` を呼ばずに終わる task のための保険。

- 理由: `settle` は task の Promise が解決した後にしか走らない。open 失敗時に保持フレームの callback（`#dropHeld` が予約）や、open 直後の喪失で出る `close` のリスナーが `open()` を呼ぶと、`settle` 前なので古い `#openP` が返り、再試行されなかった
```ts
async #runOpen(epoch, finish) {
	if (epoch !== this.#epoch) throw canceled();
	this.#state = "opening";
	let port;
	try { port = await attemptOpen(this.#options); }      // 毎回新しい SerialPort
	catch (cause) {
		if (epoch !== this.#epoch) throw canceled();
		this.#state = "closed"; this.#route = "reject";
		finish();                                            // callback 内の open() は新しい試行になる
		this.#dropHeld(openFailed(cause));
		throw openFailed(cause);
	}
	if (epoch !== this.#epoch) { await closeQuietly(port); throw canceled(); }
	this.#conn = new Connection(port, this.#options, (conn, err) => this.#onConnLost(conn, err));
	this.#state = "open"; this.#route = "conn";
	const held = this.#held; this.#held = null;
	if (held) this.#conn.submit(held.frame, held.callbacks);
	finish();                                              // リスナーや直後の喪失から見て open は完了済み
	this.#emitSafe("open", { reconnected: false });
}
async #runClose(blackout, timeoutMs, finish): Promise<Error | null> {
	const conn = this.#conn; this.#conn = null;
	let err = null;
	if (conn) { this.#state = "closing"; err = await conn.shutdown({ blackout, timeoutMs }); }
	if (this.#state === "closing") this.#state = "closed";
	finish();                                              // close リスナー内の close() / open() は新しい操作
	if (conn) this.#emitSafe("close", { disconnected: false, willReconnect: false, error: conn.lostError });
	return err;
}
#onConnLost(conn, error) {                               // Connection から同期で呼ばれる
	if (conn !== this.#conn || this.#state !== "open") return; // closing 中は #runClose が処理
	this.#conn = null;
	const restore = conn.latestFrame;
	void this.#enqueue(() => conn.dispose());              // OS close 完了を待つ（最初の試行より前）
	if (reconnectEnabled) {
		this.#state = "reconnecting"; this.#route = "retain";
		this.#held = restore ? { frame: restore, callbacks: [] } : null;
		this.#rc = { attempt: 0, timer: null, waiters: [] };
		this.#emitSafe("close", { disconnected: true, willReconnect: true, error });
		this.#scheduleReconnect(error);
	} else {
		this.#state = "closed"; this.#route = "reject"; this.#held = null;
		this.#emitSafe("close", { disconnected: true, willReconnect: false, error });
	}
}
```
- `attemptOpen`: `new SerialPort({ path, baudRate, autoOpen: false })` 直後に**外さない** `error` リスナーを付けてから `port.open(cb)`。コンストラクタの throw も open 失敗扱い
  - `OPEN_TIMEOUT_MS`（5000）以内に open の callback が返らなければ `name: "TimeoutError"`、message `Open did not complete within 5000 ms` の Error で reject（呼び出し側で `ERR_OPEN_FAILED` の cause になる）。再接続の試行でも同じで、失敗した試行として数える
  - 上限の判定は `startDeadline`（§A3「時間上限の判定」）。上限は第 3 引数で差し替えられる（テスト専用。`UsbProDMX` は常に既定値で呼ぶ）
  - 上限後に遅れて open が成功したら、そのポートを `closePort` で静かに閉じてリークさせない（失敗なら何もしない）
    - 閉じ終えるまでの短い間はそのポートがロックを持つので、上限の直後の `open()` が 1 回「locked」で失敗することがある（README の open の上限の説明に明記）
  - これにより、開いている途中の `close()`（キューで `#runOpen` の後ろに並ぶ）も最長で上限時間までに完了する
- `#emitSafe`: リスナー例外を `queueMicrotask(() => { throw e; })` で外へ逃がし内部チェーンを壊さない
- コンストラクタの自動 open: `this.open().catch(err => { if (err.code !== "ERR_CANCELED") queueMicrotask(() => this.emit("error", err)); })`

## A3. send パイプライン

### 入口（`UsbProDMX.send`）
1. `const input = props ?? {}`、先に `input.callback` を読み（関数でない callback は無視）、続けて `universe` / `data` を読む
   - 入力の読み取り（getter・`length`・正規化のコピー）はすべて try/catch で囲み、例外は `ERR_INVALID_DATA` として callback に非同期で返す（`send()` は throw しない契約）。例: 例外を投げる getter、`length` を偽る Uint8Array（コピーで RangeError）
   - callback を最初に読むのは、ほかのフィールドが throw しても callback を呼べるようにするため。正規化（コピー）は一致判定の後なので、noChange のときはアロケーションしない
   - 配送先は入力を読み終えた後の `#route` で決める（getter が `close()` などを再入で呼んでも、古い route で `#held` に callback を残さない）
2. `universe !== 0` → error `ERR_INVALID_UNIVERSE`
3. `util.types.isUint8Array(data)` でない → error `ERR_INVALID_DATA`（Buffer は可、`number[]` 不可）
4. 長さが 1〜512 外 → error `ERR_INVALID_DATA`
5. `#route` で分岐:

| route | 動作 |
|---|---|
| reject | error `ERR_NOT_OPEN`、message `"Port is not open."` |
| conn | `#conn.latestFrame` と一致→`noChange`。違えば正規化して `#conn.submit(frame, [callback])` |
| hold | `#held.frame` と一致→`noChange`。違えば `#held` を置換し callback は引き継いで追加 |
| retain | `#held = { frame, callbacks: [] }` に置換、callback は error `ERR_NOT_OPEN`（一致判定なし） |

- 結果通知はすべて `queueMicrotask` 経由。success / noChange の message・error は undefined
- `success` =「書き込まれ、OS のシリアルドライバが送り終えた（drain 済み）」。FTDI チップの FIFO などに残っている場合はあるが、OS 側には滞留がない。返るまでにウィジェットの出力 1 周期程度（512ch で数十 ms）かかる

### 正規化・差分（`src/packet.ts`）
- `normalizeFrame(data)`: 長さ `max(24, data.length)` の新 Uint8Array にコピー、残り 0 埋め（呼び出し側バッファは保持しない）
- `frameEquals(frame, data)`: `frame.length === max(24, data.length)` かつ先頭一致かつ埋め部分が 0（noChange 時はアロケーションなし）
- `buildPacket(frame)`: `Buffer.allocUnsafe(frame.length + 6)` に `7E 06 LEN_LSB LEN_MSB 00 …frame… E7`（LEN = frame.length + 1）
- `isAllZero(frame)`
- 差分の基準は「最後に受理したフレーム」（保留 → 書き込み中 → 書き込み済みの順）

### Connection（`src/connection.ts`）— open 済み SerialPort を 1 つ所有
```ts
type Job = { frame: Uint8Array; callbacks: SendCallback[] };
#inFlight: Job | null; #pending: Job | null; #lastSent: Uint8Array | null;
#lastWriteStart = 0; #throttleTimer; #keepAliveTimer; #writeTimer; #stopping = false; #lost = false; lostError?: Error;
#ioSteps = 0;                                   // 完了した write と drain の数。書き込みの監視と shutdown の progress

get latestFrame() { return this.#pending?.frame ?? this.#inFlight?.frame ?? this.#lastSent; } // 喪失後は #restore

submit(frame, callbacks) {
	if (this.#pending) { this.#pending.frame = frame; this.#pending.callbacks.push(...callbacks); } // 合流
	else this.#pending = { frame, callbacks: [...callbacks] };
	this.#pump();
}
#pump() {
	if (this.#inFlight || !this.#pending || this.#lost) return;
	const wait = this.#stopping ? 0 : clamp(this.#lastWriteStart + minIntervalMs - Date.now(), 0, minIntervalMs);
	if (wait > 0) { this.#throttleTimer ??= setTimeout(() => { this.#throttleTimer = null; this.#pump(); }, wait); return; }
	const job = this.#pending; this.#pending = null; this.#inFlight = job;
	this.#lastWriteStart = Date.now(); clearTimeout(this.#keepAliveTimer);
	this.#armWriteTimer(job);                       // writeTimeoutMs 後（I/O のポーリングの後）も #inFlight === job なら #fail(TimeoutError, job)。progress は #ioSteps
	this.#port.write(buildPacket(job.frame), (err) => this.#onOsWriteDone(job, err));
}
#onOsWriteDone(job, err) {                        // write の callback = OS のバッファに入っただけ
	if (err || this.#inFlight !== job) return this.#onWriteDone(job, err); // 捨てた job は drain しない
	if (!this.#port.isOpen) return this.#onWriteDone(job, new Error("Port closed before the drain")); // 閉じかけのポートは drain が返らないので喪失
	this.#ioSteps++;                               // drain はここから始まるので、時間上限のやり直しの手がかりにする
	this.#port.drain((err) => this.#onWriteDone(job, err));
}
#onWriteDone(job, err) {                          // write と drain の両方が済んだ（またはどちらかが失敗した）
	if (this.#inFlight !== job) return;            // 喪失（監視タイマー含む）・shutdown タイムアウトで捨てた job の遅い完了は無視
	this.#inFlight = null; this.#writeTimer?.cancel();   // タイマーと判定用の immediate の両方を解除
	if (err) return this.#fail(err, job);         // drain の失敗も喪失
	this.#ioSteps++;
	this.#lastSent = job.frame;
	this.#armKeepAlive();
	complete(job.callbacks, SendStatus.success);  // queueMicrotask 経由
	this.#notifyIdle(); this.#pump();
}
#fail(cause, job?) {                            // write 失敗 / port の "close"・"error"
	if (this.#lost) return; this.#lost = true; clearTimers();
	const error = this.lostError = new UsbProDMXError("ERR_DISCONNECTED", "...", { cause });
	const cbs = [...(job ?? this.#inFlight)?.callbacks ?? [], ...this.#pending?.callbacks ?? []];
	this.#restore = this.#pending?.frame ?? (job ?? this.#inFlight)?.frame ?? this.#lastSent;
	this.#inFlight = this.#pending = this.#lastSent = null;
	complete(cbs, SendStatus.error, error);
	this.#notifyIdle();
	if (!this.#stopping) this.#onLost(this, error);
}
```
- 合流: 追い越されたフレームの callback は保留ジョブへ引き継ぎ、その write 結果で先着順に確定（README に「success はそのフレームか、それを置き換えた新しいフレームが書かれたこと」と明記）
- minIntervalMs: write 開始間隔の下限。最初は即時、間隔内に来たものは最新だけを末尾で必ず書く。時刻は `Date.now()`（fake timers 対応）
- write 失敗 = 接続喪失（その後のストリームは使えない）。`#lastSent` 破棄。drain の失敗も同じ。serialport は drain の失敗では自分でポートを閉じないので、後始末の `dispose()` が `port.close()` する
- drain 待ち: write の callback は OS のバッファに入った時点で返る。drain の完了までを 1 回の書き込みとし、`#inFlight` を解かない。こうすると次の write はウィジェットが前のフレームを受け取ってからになり、その間のフレームは `#pending` に合流する
  - drain（`tcdrain` / `FlushFileBuffers`）は libuv のスレッドプールで待つ。送り続けている間はスレッドを 1 本ほぼ使い続ける（README に `UV_THREADPOOL_SIZE` とともに明記）
  - shutdown の最後の drain は残す（書き込み済みのフレームは drain 済みなので、すぐ返る）
- port の `error` / `close` リスナーは**外さない**（停止中・喪失後は無視）
- `dispose()`: `port.isOpen` なら close。そうでなければ `port.closing` が false になるまで 10ms 間隔で待つ（最大 1 秒）。write 失敗直後の最初の `close` イベントは OS close 完了前に出るので合図にしない
  - 待ちは回数で数える（100 回）。各回の確認は I/O のポーリングの後に行う（`startDeadline` で 10ms 待つ）ので、ループが止まっている間に終わった OS close も最後の確認で見える

### close 時の保留 write（`Connection.shutdown`）
```ts
async shutdown({ blackout, timeoutMs }): Promise<Error | null> {
	this.#stopping = true; clearTimers();
	let timedOut = false;
	if (!this.#lost) {
		timedOut = await raceWithTimeout(this.#flush(blackout), timeoutMs);
		if (timedOut) failOutstanding("ERR_CANCELED");
	}
	if (this.#lost) { await this.dispose(); return null; } // 喪失はフラッシュを早く終わらせるのでタイムアウトと重ならない
	const closeError = await closePort(this.#port);         // 失敗は ERR_CLOSE_FAILED（2 秒超えも含む）
	return timedOut ? closeTimeout(timeoutMs, { cause: closeError ?? undefined }) : closeError;
}
requestBlackout() { this.#blackoutRequested = true; }  // 判断点より後の要求は読まれないので無効
async #flush() {                                      // shutdown は options.blackout なら #blackoutRequested = true にしてから呼ぶ
	this.#pump(); await this.#idle();              // 書き込み中・保留を書き切る（間引き無視）
	if (this.#blackoutRequested && !this.#lost && !isAllZero(this.#lastSent)) { // ← 判断点
		this.#pending = { frame: new Uint8Array(this.#lastSent?.length ?? 512), callbacks: [] };
		this.#pump(); await this.#idle();
	}
	if (!this.#lost && this.#port.isOpen) await new Promise((r) => this.#port.drain(() => r()));
}
```
- フラッシュ・blackout・drain 全体に `timeoutMs`（既定 1000）。超えたら強制クローズし、`ERR_CLOSE_TIMEOUT` を返す
  - message は `Flushing did not finish within <n> ms; the port was closed anyway.`。フレームは書けていて drain だけが遅れた場合もあるので、「書けなかった」とは言わない中立の文言にする
  - 判定は `startDeadline` に `progress`（`#ioSteps`: 完了した write と drain の数）を渡して行う。ループが止まっていた間に write か drain が完了していた（判定のための I/O のポーリングで進んだ）なら、残りの手順（その書き込みの drain・次の書き込み・最後の drain）に `timeoutMs` をかけ直す。drain は書き込みの完了を待ってから始まる別の I/O なので、ポーリング 1 回分の猶予では間に合わない
  - 保留中の send callback は `ERR_CANCELED`。close の Promise は resolve し、エラーは close の callback（なければ `error` イベント）へ。changeOptions の内部 close では `error` イベント
  - close 失敗（`ERR_CLOSE_FAILED`）とタイムアウトが重なったら先に起きた方を通知し、もう一方を `cause` に入れる。タイムアウトは必ず OS close より先に起きるので、実際には `ERR_CLOSE_TIMEOUT`（cause: `ERR_CLOSE_FAILED`）になる
- `drain` は `port.isOpen` のときだけ（未 open では callback が返らない）

### 時間上限の判定（`startDeadline`）
```ts
startDeadline(ms, onExpire, { unref?, progress? }): { cancel() }
// setTimeout(ms) → setImmediate → （progress が変わっていれば setTimeout からやり直す）→ onExpire()
```
- Node はループの各周回で、期限の来たタイマーを I/O のポーリングより先に処理する。利用者の同期処理（`Atomics.wait`・重い計算など）でループが上限より長く止まると、止まっている間に完了した I/O の callback より先にタイマーが発火する。そのまま判定すると、成功した書き込み・open・close を時間切れと誤判定する（レビュアーが実バインディングで確認。完了済みのスレッドプール処理が、タイマー時点では 20 回中 20 回未完了に見え、`setImmediate` の後では 0 回）
- そこでタイマーは `setImmediate` を積むだけにし、判定はその中（ポーリングの後の check フェーズ）で行う。時間内に終わった操作は、ポーリングで届いた callback の中で `cancel()` するので、判定は走らない
- `cancel()` はタイマーと判定用の immediate の両方を解除する。書き込みの監視は `#clearWriteTimer`（完了・喪失・shutdown のすべての経路で呼ばれる）で解除する
- `progress`: 複数の手順からなる操作（書き込みの監視と close のフラッシュ）用。タイマー発火時と判定時で値が変わっていれば、ループに止められていた手順が進んだので、上限を最初からやり直す。手順の数は有限（書き込みの監視は write・drain、フラッシュは書き込み中・保留・全 0 のそれぞれの write・drain と最後の drain）なので、やり直しも有限回
  - ループが止まっていなければ、タイマーの発火前の進みは数えないので、write と drain の合計が上限を超えた時点で時間切れになる。やり直しが起きるのは、判定の直前のポーリングで手順が進んだときだけ
- `unref`: 書き込みの監視だけが使う（タイマーと immediate の両方を unref）
- 適用先: 書き込みの監視（`writeTimeoutMs`、`progress` あり）、open の上限（5 秒）、close のフラッシュ（`timeoutMs`、`progress` あり）、OS close の上限（2 秒）、serialport が始めた close を待つポーリング（`pause`）
- ループの停止で判定が遅れることはあるが、停止だけで時間切れにはならない。本当に返らない操作（`hangWrite` など）は、停止の後も従来どおり時間切れになる

## A4. keep-alive
- `keepAliveMs` 既定 1000、0 で無効。実効値 `max(keepAliveMs, minIntervalMs)`
- write 成功完了ごとにタイマー張り直し。発火時に open・書き込み中/保留なし・`#lastSent` ありなら同じフレームを内部ジョブ（callback なし）で書く
- ユーザーの同一データ send は従来どおり `noChange`。内部再送は send 結果にも差分基準にも影響しない
- 最初のフレーム送信前は何も書かない（勝手にゼロを出さない）
- keep-alive の write 失敗 → 通常の喪失経路（`close {disconnected:true}`）。静止中の抜線検出は約 `keepAliveMs`
- `keepAliveMs: 0` のときは、次に実際に書き込みが発生したときに気づく（同じデータの send は noChange で書かないので気づけない）
- keep-alive タイマーは `unref()`（書き込みの監視タイマーと再接続の安定判定タイマーも同様）
- `resume()` による読み出しはしない（未検証経路を増やさない）

### 書き込みの監視タイマー（`writeTimeoutMs`）
- 既定 2000、0 で無効。検証はほかのタイマー系と同じ（0〜2^31−1 の有限数）
- write 開始時に張り、drain の完了・write か drain の失敗で解除。ユーザーの書き込みでも keep-alive の書き込みでも、write と drain が `writeTimeoutMs` 以内に完了しなければ `#fail(cause, job)` で通常の喪失経路（`close {disconnected:true}`、再接続有効なら reconnecting）
- 判定は `startDeadline`（§A3）。タイマーの後に I/O のポーリングを 1 回挟み、それでも `#inFlight === job` なら喪失とする。ループが止まっている間に完了した書き込みは喪失にしない
  - `progress` に `#ioSteps` を渡す。止まっている間に write が完了すると、drain はその後のポーリングで始まるので、同じ周回の判定では必ず未完了に見える。手順が進んでいたら上限をかけ直し、drain に `writeTimeoutMs` を与える（ないと EL1・EL2 が失敗する）
- 抜線は drain の最中に起きることが多くなる。`tcdrain` / `FlushFileBuffers` がエラーで返れば serialport のエラーが cause になり、返らなければ監視タイマーで喪失になる（cause は TimeoutError）。返らない drain はスレッドプールのスレッドを占有したまま残るので、実機確認の項目 11・12 で検出の経路を記録する
- cause は `name: "TimeoutError"`、message `Write did not complete within <n> ms` の Error。実機確認スクリプトはこの `name` で「書き込みエラーによる検出」と「監視タイマーによる検出」を区別するので、形を変えない
- 喪失を宣言した後でハングしていた write が返っても無視（`#inFlight !== job`）。drain も始めない
- shutdown（close）中は張らず、張っていれば解除する。close の `timeoutMs` に任せる
- 喪失後の `dispose()` は write が残ったままの `port.close` になり得るが、`closePort` の既存の上限（2 秒）で打ち切る
- タイマーと判定用の immediate は `unref()`（監視だけでプロセスを生かさない）

## A5. 自動再接続
- 既定無効。`reconnect: true` で既定値、オブジェクトで個別指定
- 対象は「一度 open になった接続の予期しない喪失」のみ。初回 open 失敗は再試行しない（パス間違いを即表面化）
```ts
#onConnLost(conn, error) {                               // §A2 の続き（再接続有効時）
	const probation = this.#probation?.conn === conn ? this.#probation : null;
	this.#endProbation();
	const attempt = probation?.attempt ?? 0;               // 未安定の喪失は前回の試行の続き
	if (attempt >= maxAttempts) {                          // 最後の試行が失敗した
		this.#state = "closed"; this.#route = "reject"; this.#held = null;
		this.#emitSafe("close", { disconnected: true, willReconnect: false, error });
		if (epoch === this.#epoch && this.#state === "closed") // リスナー内で open() / close() / changeOptions() されていない
			this.#emitSafe("error", reconnectFailed(attempt, error));
		return;
	}
	this.#rc = { attempt, timer: null, waiters: [], options: probation?.options ?? reconnect };
	// 以降は §A2 と同じ（reconnecting へ、close emit、#scheduleReconnect）
}
#scheduleReconnect(lastError) {
	const rc = this.#rc; rc.attempt += 1;
	if (rc.attempt > maxAttempts) {
		this.#state = "closed"; this.#route = "reject"; this.#held = null; this.#rc = null;
		rejectAll(rc.waiters, reconnectFailed(lastError));
		return this.#emitSafe("error", reconnectFailed(lastError));
	}
	const delayMs = Math.min(maxDelayMs, initialDelayMs * factor ** (rc.attempt - 1));
	const epoch = this.#epoch;
	rc.timer = setTimeout(() => void this.#enqueue(() => this.#reconnectAttempt(epoch)), delayMs);
	this.#emitSafe("reconnecting", { attempt: rc.attempt, delayMs, error: lastError });
}
async #reconnectAttempt(epoch) {
	const stale = () => epoch !== this.#epoch || this.#state !== "reconnecting";
	if (stale()) return;
	let port;
	try { port = await attemptOpen(this.#options); }
	catch (cause) { if (!stale()) this.#scheduleReconnect(openFailed(cause)); return; }
	if (stale()) return closeQuietly(port);
	const waiters = this.#rc.waiters; this.#rc = null;
	this.#conn = new Connection(..., onFirstWrite = (c) => this.#onConnWritten(c)); this.#state = "open"; this.#route = "conn";
	this.#startProbation(this.#conn, rc);                  // 試行回数・設定を保持し、maxDelayMs のタイマー（unref）を張る
	const held = this.#held; this.#held = null;
	if (held) this.#conn.submit(held.frame, []);
	resolveAll(waiters);
	this.#emitSafe("open", { reconnected: true });
}
```
- 復元フレーム: 切断時点の最新。再接続中に send されたらその最新
- 安定判定（`#probation`）: 再接続で開いた接続は、書き込み（復元フレーム・新しいフレーム・keep-alive のどれでも）が 1 回成功するか、喪失せずに `maxDelayMs` だけ open のまま経過するまで「未安定」
  - 時間による安定は、書き込みが未完了の間は成立させない。`maxDelayMs` のタイマーの発火時に書き込み中（`conn.writing`: 書き込み中か保留あり）なら、`#probation` を残したままタイマーだけ消し、その書き込みの結果で決める（成功→`onFirstWrite` で安定、喪失→`#onConnLost` で未安定の喪失）
  - 理由: `maxDelayMs` ≤ `writeTimeoutMs` だと、返らない書き込みでは監視タイマーより先に安定と判定され、喪失のたびに attempt 1・`initialDelayMs` に戻って断念しなくなる（レビュー指摘）
  - 未安定の間は試行回数（`attempt`）と喪失時点の設定を保持する。安定したら破棄し、次の喪失は attempt 1・`initialDelayMs` から
  - 未安定で喪失したら、前回の試行回数の続きからバックオフを延ばし、`maxAttempts` にも数える
  - `open {reconnected:true}` と `close {disconnected:true}` は毎回出す。再接続を待つ `open()` は open 成功時点で resolve
  - 上限到達時の `close` は `willReconnect: false`（もう試行しないため）。`close` リスナー内で `open()` / `close()` / `changeOptions()` されたら、利用者が引き継いだので `error` は出さない（条件は epoch が変わっていないことと、state が closed のままであること。`open()` は epoch を変えないので state で判定する）
  - 判定用タイマーは `unref()`。`close()` / `changeOptions()` で同期的に解除する（I4）
  - Connection は 4 番目の引数 `onFirstWrite` で最初の書き込み成功を同期で通知する
- README 注意: Linux の `/dev/ttyUSBn` は再割当され得るので `/dev/serial/by-id/…` 推奨。再接続有効インスタンスは使い終わったら必ず `close()`

## A6. ブラックアウト
- `close(callback?)` / `close(options, callback?)`。引数なし `close()` は artnet-dmx と同形（戻り値が reject しない Promise になるだけ）
- 引数は緩く解釈: 第 1 引数が関数→callback / オブジェクト→`blackout` は boolean のときだけ、`timeoutMs` は 0 以上の有限数のときだけ採用（イベントオブジェクトを渡されても壊れない）
- `blackout` 省略時は `blackoutOnClose`（既定 false）。`changeOptions` の内部 close は旧設定に従う
- 複数の close 要求の blackout は OR。判断の時点は `Connection.shutdown` が「受け付け済みのフレームを書き切り、全 0 フレームを積むか判断する時点」。それまでに届いた要求（close()・changeOptions の内部 close）のどれかが blackout なら書く。判断後の要求は採用しない
  - 要求は接続に紐づける: close() / changeOptions() は呼び出し時に、open 中の `#conn` か shutdown 中の `#closingConn` へ `requestBlackout()`。close() は以降の open をすべて取り消すので、ある close 要求が閉じ得る接続は呼び出し時点のその接続だけ
  - 例: `close(); close({blackout:true})`、`changeOptions(); close({blackout:true})`、`close(); open(); close({blackout:true})` はいずれもブラックアウトする
  - `blackoutOnClose: true` のインスタンスで `close({blackout:false})` の後に、判断の前に引数なしの `close()` や `changeOptions()` を呼ぶと、後の呼び出しの既定値（true）で消灯する。OR の仕様どおりの挙動で、`blackout: false` が打ち消すのはその呼び出しの要求だけ（README の close とブラックアウトの節に明記）
- 手順: 保留を書き切る → 全 0 フレーム → drain → OS close（全体 `timeoutMs` 上限）
- 全 0 フレームの ch 数は直前と同じ（未送信なら 512）。直前が全 0 ならスキップ
- open 状態でないとき（opening / reconnecting / closed / 喪失済み）は行わない。プロセス終了フックは持たず README に例を載せる

## A7. ファイル構成
```
usbpro-dmx/
├─ .github/workflows/ci.yml, publish.yml / dependabot.yml
├─ docs/design.ja.md（本付録）, docs/hardware-check.ja.md（§A10）
├─ examples/  素の .mjs、import は "usbpro-dmx"（自己参照、要 build）
│  ├─ list.mjs / basic.mjs / reconnect.mjs
│  └─ hardware-check.mjs  対話式実機確認。--path, --set "1=255,6=255"。項目ごとの合否と計測時間を表で出し、失敗で exit 1
├─ src/ index.ts（export のみ）/ usbpro-dmx.ts（ファサード・状態機械・キュー・send 振り分け・再接続）/ connection.ts / packet.ts / options.ts / errors.ts / enums.ts / constants.ts / types.ts
├─ test/
│  ├─ tsconfig.json / setup.ts（vi.mock("serialport")）
│  ├─ helpers/controllable-binding.ts / helpers/harness.ts（生成・イベント記録・パケット分解）
│  ├─ types/usage.ts（コンパイルのみ、@ts-expect-error 入り）
│  ├─ smoke/cjs.cjs, smoke/esm.mjs
│  └─ packet / options / binding / connection / lifecycle / send / keepalive / reconnect / close-blackout / list / event-loop .test.ts
├─ .editorconfig .gitignore .node-version(24) biome.json
├─ CHANGELOG.md LICENSE(MIT, Copyright (c) 2026 K28) README.md README.ja.md
└─ package.json package-lock.json tsconfig.json tsconfig.build.json vitest.config.mts
```

## A8. package.json / tsconfig / CI

### package.json（バージョンは実装時に `npm view` で最新を確認して固定）
```json
{
	"name": "usbpro-dmx",
	"version": "0.1.0",
	"description": "ENTTEC DMX USB Pro controller for Node.js with an artnet-dmx compatible API",
	"keywords": ["dmx", "dmx512", "enttec", "dmx-usb-pro", "usb-pro", "lighting", "serialport", "ftdi"],
	"license": "MIT",
	"author": "K28",
	"homepage": "https://github.com/k28mrn/usbpro-dmx#readme",
	"repository": { "type": "git", "url": "git+https://github.com/k28mrn/usbpro-dmx.git" },
	"bugs": { "url": "https://github.com/k28mrn/usbpro-dmx/issues" },
	"type": "commonjs",
	"main": "./dist/index.js",
	"types": "./dist/index.d.ts",
	"exports": {
		".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" },
		"./package.json": "./package.json"
	},
	"files": ["dist", "src", "CHANGELOG.md"],
	"sideEffects": false,
	"engines": { "node": ">=22" },
	"publishConfig": { "access": "public" },
	"scripts": {
		"clean": "node -e \"require('node:fs').rmSync('dist',{recursive:true,force:true})\"",
		"build": "npm run clean && tsc -p tsconfig.build.json",
		"typecheck": "tsc -p tsconfig.json && tsc -p test/tsconfig.json",
		"lint": "biome check .",
		"format": "biome check --write .",
		"test": "vitest run",
		"test:watch": "vitest",
		"test:smoke": "node test/smoke/cjs.cjs && node test/smoke/esm.mjs",
		"check:pack": "publint --strict && attw --pack .",
		"check": "npm run lint && npm run typecheck && npm test && npm run build && npm run test:smoke && npm run check:pack",
		"prepublishOnly": "npm run check"
	},
	"peerDependencies": { "serialport": "^12.0.0 || ^13.0.0" },
	"devDependencies": {
		"@arethetypeswrong/cli": "latest を確認",
		"@biomejs/biome": "latest を確認（exact）",
		"@serialport/binding-mock": "10.2.2",
		"@types/node": "^22",
		"publint": "latest を確認",
		"serialport": "^13.0.0",
		"typescript": "^7（ビルド不可なら ^6）",
		"vitest": "latest を確認（engines >=22 なので最新メジャー可）"
	}
}
```
- `publishConfig.provenance` は入れない（手元からの仮版の publish が失敗するため。CI では Trusted Publishing が自動付与）
- `prepare` は置かない。`src` 同梱は sourceMap / declarationMap の参照先。`CHANGELOG.md` は npm が自動では同梱しないので `files` に明記する
- README.md 内の README.ja.md へのリンクは GitHub の絶対 URL にする（npmjs.com 上でも辿れるように）
- Biome: `npx biome init` で生成し、タブ・80 桁・ダブルクォート・末尾カンマ all・recommended、`useImportType` / `useExportType` / `useNodejsImportProtocol` を error、`dist` 除外

### tsconfig
```jsonc
// tsconfig.json（src 用、typecheck / エディタ）
{ "compilerOptions": {
	"target": "ES2022", "lib": ["ES2022"], "module": "Node16", "moduleResolution": "Node16", "types": ["node"],
	"strict": true, "noUncheckedIndexedAccess": true, "noImplicitOverride": true, "noFallthroughCasesInSwitch": true,
	"isolatedModules": true, "esModuleInterop": true, "forceConsistentCasingInFileNames": true, "skipLibCheck": true, "noEmit": true
}, "include": ["src"] }
// tsconfig.build.json
{ "extends": "./tsconfig.json", "compilerOptions": { "noEmit": false, "rootDir": "src", "outDir": "dist",
	"declaration": true, "declarationMap": true, "sourceMap": true }, "include": ["src"] }
// test/tsconfig.json（vitest は ESM 専用なので bundler 解決）
{ "extends": "../tsconfig.json", "compilerOptions": { "module": "Preserve", "moduleResolution": "Bundler" },
  "include": ["./**/*.ts", "../src/**/*.ts", "../vitest.config.mts"] }
```
- package.json に `"type": "commonjs"` を明示する（publint の推奨。省略時も CJS 扱いだが、明示して解釈の揺れをなくす）→ `module: Node16` の出力は CJS
- `verbatimModuleSyntax` は CJS 出力と両立しないので不使用。`isolatedModules` + Biome で `import type` / `export type` を強制
- `vitest.config.mts`: `test.include: ["test/**/*.test.ts"]`, `setupFiles: ["test/setup.ts"]`, `restoreMocks: true`

### CI（`ci.yml`）— main への push と pull_request
- check ジョブ（ubuntu, Node 24）: `npm ci` → `npm run check`
- test マトリクス:

| OS | Node | serialport |
|---|---|---|
| ubuntu | 22 / 24 / 26 | 13 |
| ubuntu | 22 / 24 | 12（`npm ci && npm i --no-save serialport@12` 後に `npm test`） |
| macos / windows | 24 | 13 |

- `actions/checkout` / `actions/setup-node` は実装時点の最新メジャー（入力名を確認）

### publish（`publish.yml`）
```yaml
on: { push: { tags: ["v*.*.*"] } }
permissions: {}                      # ジョブごとに必要な権限だけを与える
concurrency: { group: "publish-${{ github.ref }}", cancel-in-progress: false }
jobs:
  build:                             # 検査・ビルド・pack。このジョブからは publish できない
    runs-on: ubuntu-latest
    permissions: { contents: read }
    outputs: { skip, dist-tag, tarball }
    steps:
      - uses: actions/checkout@<SHA> # v7.0.1（persist-credentials: false）
      - uses: actions/setup-node@<SHA> # v7.1.0（node-version: 24、package-manager-cache: false）
      - タグと package.json の version を照合（不一致なら失敗）。プレリリース（version に "-"）は dist-tag=next、それ以外は latest
      - 公開済みなら skip=true（以降のステップと publish ジョブを飛ばす）
      - run: npm ci
      - run: npm run check
      - npm pack --ignore-scripts で tarball を作り、actions/upload-artifact@<SHA>（v7.0.2）でアップロード
  publish:
    needs: build
    if: needs.build.outputs.skip != 'true'
    runs-on: ubuntu-latest
    environment: npm                 # npmjs.com の Trusted Publisher の Environment 名と一致させる
    permissions: { contents: read, id-token: write }
    steps:                           # checkout と npm ci はしない（OIDC トークンがある間に依存のコードを動かさない）
      - uses: actions/setup-node@<SHA> # v7.1.0（node-version: 24、registry-url: "https://registry.npmjs.org"、キャッシュ無効）
      - uses: actions/download-artifact@<SHA> # v8.0.2（build の tarball）
      - tarball の package/package.json を tar -xzOf で取り出し、node -e で name が usbpro-dmx・version がタグと一致するか検査（値は env 経由。外部の依存は使わない）
      - run: npm publish "./${TARBALL}" --ignore-scripts --access public --tag "${DIST_TAG}"
```
- action はすべてコミット SHA で固定する（checkout v7.0.1、setup-node v7.1.0、upload-artifact v7.0.2、download-artifact v8.0.2）。tarball の検査のために action は増やさない
- `run` に `${{ }}` の式を直接展開しない。build ジョブの出力は env で渡し、タグは既定の環境変数 `GITHUB_REF_NAME` を読む
- npm を更新するステップは置かない。Trusted Publishing は npm ≥11.5.1 が必要で、Node 24 同梱の npm（11.19）で足りる
- トークンは使わない。npm は publish ジョブの OIDC トークンで認証し、公開リポジトリ・公開パッケージなら provenance を自動で付ける（`--provenance` / `publishConfig.provenance` は不要）。tarball の publish ではライフサイクルスクリプトは動かない（`--ignore-scripts` は明示のため）
- 詳細と Trusted Publisher の登録手順は `docs/releasing.ja.md` を参照
- `dependabot.yml`: npm と github-actions を週次。`@types/node` のメジャー更新は ignore

## A9. テストケース

### モック方法
`test/setup.ts` で `vi.mock("serialport", …)` を 1 か所に置き、`SerialPort` を差し替える（本番コード変更不要）。
```ts
// test/helpers/controllable-binding.ts
export const control = { openDelayMs: 0, hangOpen: false, closeDelayMs: 0, failOpen: null, failWrite: null, writeDelayMs: 0, hangWrite: false, failClose: null, hangDrain: false, drainDelayMs: 0, failDrain: null, ports: [] };
export const ControllableBinding = {
	...MockBinding,
	async open(options) {
		if (control.hangOpen) return new Promise(() => {});
		if (control.openDelayMs) await delay(control.openDelayMs);
		if (control.failOpen) throw control.failOpen;
		const port = await MockBinding.open(options);
		const close = port.close.bind(port), write = port.write.bind(port);
		port.close = async () => { if (control.closeDelayMs) await delay(control.closeDelayMs); return close(); }; // 遅延中は lock 保持
		port.write = async (b) => { if (control.hangWrite) return new Promise(() => {}); if (control.writeDelayMs) await delay(control.writeDelayMs); if (control.failWrite) throw control.failWrite; return write(b); };
		control.ports.push(port);
		return port;
	},
};
// setup.ts の差し替えクラス
class SerialPort extends actual.SerialPortMock {
	static list = ControllableBinding.list;
	constructor(o, cb) { super({ ...o, binding: ControllableBinding }, cb); }
}
```
- 書き込みバイト列は `control.ports[i].recording`（`createPort(path, { record: true })`）
- 抜線 = `failWrite` に ENXIO、不在 = `failOpen`、再挿入 = `failOpen = null`
- モックは `process.nextTick` を使うので fake timers 下は `await vi.advanceTimersByTimeAsync()`
- fake timers は `vi.useFakeTimers({ toNotFake: ["setImmediate", "clearImmediate"] })`。時間上限は `setImmediate` で判定する（§A3）。`advanceTimersByTimeAsync` は偽のタイマーを 1 つ実行するたびに本物のイベントループを回すので、本物の `setImmediate` ならタイマーと同じ偽の時刻で判定が走る（偽の `setImmediate` は tick 中だと 1ms 後に積まれ、すべての上限が 1ms ずれる）
- `control.realIo`: open・write・drain・close がそれぞれスレッドプールの要求（`fs.access`）を 1 回待つ。結果が実バインディングと同じくポーリングのフェーズで届く（実タイマーのテスト用）。`control.duringIo(operation)` はその要求の完了前に同期で呼ばれ、テストはここでループを止める
- 各テスト後に `MockBinding.reset()`・`control` 初期化・`vi.getTimerCount() === 0` 確認

### packet / options
- P1 512ch → 518 byte、先頭 `7e 06 01 02 00`、末尾 `e7` / P2 24ch → 30 byte、長さ `19 00` / P3 1・15・23 → 24 に 0 埋め、24・100・512 はそのまま、戻り値はコピー / P4 `frameEquals` が埋め込み込みで一致判定、長さ違い・先頭末尾 1 byte 違いを検出 / P5 入力判定（Uint8Array・Buffer 可、number[]・Uint8ClampedArray・長さ 0・513 不可）
- O1 既定値（`writeTimeoutMs: 2000` を含む）/ O2 undefined は上書きしない / O3 reconnect の true・オブジェクト・false / O4 不正値は同期 throw（表駆動、`writeTimeoutMs` を含む）/ O5 changeOptions のマージ

### lifecycle
- L1 自動 open で state が同期で opening、`open {reconnected:false}` 1 回
- L2 path なしは closed。`open()` は `ERR_NO_PATH`、send は `ERR_NOT_OPEN`
- L3 `autoOpen:false` → `open()` で開く
- L4 opening 中の `open()` は同じ Promise。open 中は即 resolve で `open` 再発火なし
- L5 自動 open 失敗は `error`（`ERR_OPEN_FAILED`、cause 付き、message に `Error: ` が二重に入らない）、`open`/`close` は出ない
- L6 `open()` 失敗は reject のみ、`error` は出ない
- L7 `close()` 後に同じパスを別インスタンスで即 open できる（`closeDelayMs: 50`）
- L8 `close(cb)` は OS close 後に `cb(null)`、Promise も resolve
- L9 二重 close は両方 OS close 後に完了、`close` イベント 1 回
- L10 opening 中 close（`openDelayMs`）でイベントなし、`open()` は `ERR_CANCELED`、リークなし（再 open 可）
- L11 closed での close は即 resolve でイベントなし
- L12 `close(); open()` 連続で成功、順序 `close` → `open`
- L13 `open(); close(); open()` で `open` はちょうど 1 回
- L14 同一パスへの changeOptions（`closeDelayMs: 50`）がエラーなく成功
- L15 別パスへの changeOptions で `path` が同期更新、旧ポート閉→新ポート開
- L16 changeOptions 3 連続で最後のパスだけ開く、reject しない
- L17 `autoOpen:false` の changeOptions は閉じたまま、`open()` で開ける
- L18 不正値の changeOptions は同期 throw で状態不変
- L19 changeOptions の再 open 失敗は `error` イベント、Promise は resolve
- L20 `const { open, close, changeOptions } = dmx` が動く
- L21 open / close / changeOptions を乱数で 200 回、I1・最終状態の整合・未処理例外なし
  - 拡張: シード固定の乱数シナリオ 300 本（12 テスト × 25 本、各 30 操作）。open / close（引数・callback の有無を乱択）/ changeOptions（path・autoOpen・reconnect）/ send に加え、喪失の注入（port の error・OS close）、`failWrite` / `hangWrite` / `failOpen` の切替、再接続の有効・無効、`writeTimeoutMs` の有無、`open` / `close` / `reconnecting` リスナーからの再入を混ぜる。最後に障害を解除して `close()` し、I1、I2（send callback がちょうど 1 回かつ非同期）、close callback がちょうど 1 回、最終状態 closed、残ポートなし、残タイマーなし（I4）、直後の再 open と送信成功、`error` のコードが想定内（`ERR_OPEN_FAILED` / `ERR_CLOSE_TIMEOUT` / `ERR_RECONNECT_FAILED`）を検査する
- E1 `open` / `close` / `reconnecting` のリスナーが throw しても、例外は非同期に外へ出て（uncaughtException）、内部状態は壊れない（再接続・close・再 open・送信が続けて動く）
- L22 open 失敗（存在しないパス）の保持フレーム callback 内で `open()` → 同期で opening になり新しい試行が走る。デバイスが戻っていれば成功する
- L23 open 直後の喪失で出た `close` のリスナー内で `open()` → 同期で opening になり開き直す
- L25 自動 open・changeOptions の開き直しを共有した `open()` は、失敗を reject と `error` イベントの両方で受け取る（README の「open() は error を出さない」の例外）
- L24 OS の open が返らない（`hangOpen`）と 5000ms で `ERR_OPEN_FAILED`（cause は TimeoutError）、タイマーが残らない。上限後に開いたポート（`openDelayMs: 7000`）は閉じてリークしない。開いている途中の `close()` は上限時間で完了し、`open()` は `ERR_CANCELED`

### send
- S1 最初の送信が success、バイト列一致 / S2 同一データは noChange で書き込みなし / S3 1 byte 変更で success
- S4 callback は常に非同期（検証エラー・未 open・noChange・success すべて）
- S5 `universe: 1` は `ERR_INVALID_UNIVERSE`、0 と省略は可 / S6 長さ 0・513・number[] は `ERR_INVALID_DATA`
- S7 15ch → 30 byte。同じ 15ch と同内容の 24ch は noChange。512ch に伸ばすと success
- S8 new 直後の send が open 後に書かれ success / S9 open 前に A/B/C → C だけ書かれ callback 3 つは順に success / S10 保持中の同一フレームは noChange / S11 保持中に open 失敗 → `ERR_OPEN_FAILED` / S12 保持中に close → `ERR_CANCELED`
- S13 同一 tick に 200 フレーム → 書き込み 2 回以下、最終状態は最後、callback 200 個は順に success
- S14 A（書き込み中）→ B → A で最終状態 A
- S15 `minIntervalMs: 25` で A 即時、t=5 の B と t=10 の C は t=25 に C だけ
- S24（Connection）`drainDelayMs: 30` で A 即時、t=5 の B と t=10 の C は、A の drain が終わる t=30 まで書かず、A の callback も t=30 まで返らない。t=30 に C だけ書き、B・C の callback は C の drain の後に success。ログは write・drain の交互
- S26（Connection）書き込みの開始は `minIntervalMs` と drain の長い方を待つ（drain 40ms・間隔 25ms なら 40ms、drain 5ms なら前の開始から 25ms）
- S25 drain 26ms（約 38fps のウィジェット）に 60fps で 1 秒送ると、書き込みは drain のペース（36〜38 回）に収まり、最後のフレームが書かれ、callback 60 個はすべて success
- S16 send 後に呼び出し側バッファを書き換えても出力に影響せず、次の send で差分検出
- S17 closed での send は `"Port is not open."`、第 3 引数は `UsbProDMXError`
- S18 callback なし send は throw も emit もしない
- S19 close → open 後に同一データが success（キャッシュリセット）
- S20 changeOptions 後の同一データが新ポートに書かれる / S21 `changeOptions(); send()` 同一 tick で新ポートだけに書かれる
- S22 `send(A); close()` で A が書かれてから閉じる。close 後の send は `ERR_NOT_OPEN`
- S23 例外を投げる getter（data / universe / callback）や `length` を偽る Uint8Array でも `send()` は throw せず、callback は非同期に `ERR_INVALID_DATA`。open 中・保持中・再接続中のどれでも、インスタンスはそのまま使える（再接続中は復元フレームも変わらない）。入力の getter が `close()` を呼んでも callback は取り残されない（配送は入力を読んだ後の route で決める）

### keep-alive（fake timers）
- K1 送信後 3.5 秒で同じパケットを 3 回再送 / K2 その間のユーザー send（同一）は noChange / K3 500ms ごとに変化を送れば再送なし / K4 `keepAliveMs: 0` で再送なし / K5 未送信なら何も書かない / K6 再送失敗で `close {disconnected:true}`、`error` なし / K7 close 後タイマー残らない / K8 ユーザー callback を呼ばない / K9（Connection）keep-alive の間隔は drain の完了から数える

### 書き込みの監視タイマー（fake timers）
- W1 `hangWrite` で 2000ms 後に `close {disconnected:true, willReconnect:false}`、error の cause は TimeoutError、send callback は `ERR_DISCONNECTED`、ポート・タイマーが残らない
- W2 keep-alive の書き込みも監視する / W3 再接続有効なら reconnecting を経て復帰し、最新フレームを書く（`writeTimeoutMs: 500`）
- W4 監視タイマー後に遅れて完了した write（`writeDelayMs: 3000`）は無視、callback は 1 回だけ
- W5 `writeTimeoutMs: 0` で無効（タイマーなし、close は `ERR_CLOSE_TIMEOUT`）/ W6 close 中は監視せず close の `timeoutMs` に任せる
- W7 `hangDrain` で write は完了しても 2000ms で喪失（cause は TimeoutError。上限は write と drain の合計）、ポート・タイマーが残らない
- W8 `failDrain` で `close {disconnected:true}`、cause は drain のエラー、send callback は `ERR_DISCONNECTED`、ポートは閉じる（serialport は drain の失敗では閉じない）
- W9（Connection）監視タイマーの後に成功した write（`writeTimeoutMs: 100`・`writeDelayMs: 300`。`connect()` は喪失しても dispose しないのでポートは開いたまま）は drain しない（UsbProDMX 経由の W4 では、喪失でポートが閉じて遅い write は失敗するので確かめられない）
- （Connection）serialport などがポートを閉じ始めた後に成功した write は drain せず、`Port closed before the drain` を cause に喪失とする。続く `close` イベントで二重に通知しない

### 切断・再接続（fake timers）
- R1 再接続無効で write 失敗 → callback `ERR_DISCONNECTED`、`close` 1 回、`error` なし。`open()` で開き直して同一データが送れる
- R2 再接続有効で試行間隔 500 / 1000 / 2000 / 4000 / 5000 / 5000
- R3 復帰で `open {reconnected:true}`、最後のフレームが自動で書かれる
- R4 再接続中の send は error、復帰後は最新フレームが書かれる / R5 未送信なら復帰後も書かない
- R6 再接続中の close で停止、タイマー 0、`close` 追加発火なし、`open()` waiter は `ERR_CANCELED`
- R7 試行の open 中に close → 開いたポートを閉じてリークなし
- R8 再接続中の changeOptions で新パスが通常 open、保持フレーム破棄
- R9 `maxAttempts: 3` で `error`（`ERR_RECONNECT_FAILED`）、closed
- R10 再接続中の `open()` が復帰で resolve
- R11 `closeDelayMs: 800` でも最初の試行は旧ポート close 完了後に走り成功
- R12 port の `close` / `error` イベント経由の喪失も同経路、通知 1 回
- R13 復帰後（復元フレームの書き込み成功で安定）にバックオフがリセット
- R16 open が返らない再接続試行は 5000ms で失敗扱い（次の `reconnecting` の error は cause が TimeoutError の `ERR_OPEN_FAILED`）
- R17 再接続を待っている `open()` は `changeOptions()` で `ERR_CANCELED` になる
- R14 `initialDelayMs: 50, maxAttempts: 3` で open は成功するが書き込みが失敗し続けると、遅延が 50 / 100 / 200 と延び、3 回で `ERR_RECONNECT_FAILED`（最後の `close` は `willReconnect:false`）、タイマー・ポートが残らない。最後の `close` のリスナーで `close()` すると `error` は出ない
- R15 未安定（`maxDelayMs` 未満）の喪失は試行回数を引き継ぐ。`maxDelayMs` 経過または書き込み成功で安定し、次の喪失は attempt 1
- R18 `writeTimeoutMs: 40`、`reconnect: { initialDelayMs: 5, maxDelayMs: 20, maxAttempts: 3 }` で書き込みが返らないと、遅延が 5 / 10 / 20 と延び、3 回で `ERR_RECONNECT_FAILED`（cause の cause は TimeoutError）。`maxDelayMs` より遅い書き込み（`writeDelayMs: 50`）は、完了前の喪失なら試行回数を引き継ぎ、成功すれば安定して次の喪失は attempt 1
- R19 上限到達の `close` リスナーで `open()` / `changeOptions()` を呼ぶと `error` は出ず、open に戻る（`close()` は R14）

### 時間上限とイベントループの停止（実タイマー、`test/event-loop.test.ts`）
fake timers には I/O のフェーズがないので再現できない。`vi.useRealTimers()` と `control.realIo` で、上限 150ms、停止 400ms（`Atomics.wait`）にして実際のイベントループで確かめる。ループを止めるのは、I/O の要求が出ていて結果がまだ届いていない間（その操作の上限のタイマーは動いている）。
- EL1 `send()` の直後に同期処理で止めても、書き込みは success で喪失にならない
- EL2 `setImmediate` の callback・fs の callback・I/O の後の Promise 継続の中で `send()` してすぐ止めても同じ（レビュアーの再現条件）
- EL3 40Hz のアニメーション中、送信の直後に上の 3 つと `queueMicrotask` で止めても `close` は出ず、callback はすべて success
- EL4 本当に返らない書き込み（`hangWrite`）は、止めた後も監視タイマーで喪失になる（cause は TimeoutError）
- EL5 open の上限（`attemptOpen` の第 3 引数）は、止まっている間に完了した open を成功にする
- EL6 close のフラッシュ中（保留フレームの書き込み中）に止めても、残りの全 0 と drain が書けて close の callback は `null`。フレームは 1・2・全 0 の順（`progress` によるやり直しがないと、drain が止まった後に始まるので `ERR_CLOSE_TIMEOUT` になる）
- EL7 本当に返らない drain（`hangDrain`）は、止めた後も `ERR_CLOSE_TIMEOUT`
- EL8 OS close の上限（`closePort` の第 2 引数）は、止まっている間に完了した close を成功（`null`）にする
- EL9 監視タイマーの発火と判定の間に `close()` が始まると、判定は解除され、返らない書き込みは close のタイムアウトで処理される（send callback は `ERR_CANCELED`、`close` に error なし）
- `startDeadline` 単体（fake timers）: タイマーと同じ偽の時刻で期限切れ、`cancel()` 後は呼ばれずタイマーも残らない、判定中に `progress` が変わるとやり直す
- EL10 drain の最中に止めても、書き込みは success で喪失にならない
- EL12 close のフラッシュ中、フレームの drain の最中に止めても、残りの手順に上限をかけ直して callback は `null`（drain の完了を `progress` に数えないと `ERR_CLOSE_TIMEOUT`）
- EL11 本当に返らない drain（`hangDrain`）は、止めている間に write が完了して上限をかけ直した後も、監視タイマーで喪失になる（cause は TimeoutError）
- 修正前のコードでは EL1・EL2・EL3・EL5・EL6・EL8 が失敗し、EL4・EL7 は通る（EL9 は判定の解除を外すと失敗する）
- drain 待ちで、監視タイマーに `progress` を渡さないと EL1・EL2 が、shutdown の `progress` が drain の開始を数えないと EL6 が失敗する

### close・blackout・list・型・スモーク
- B1 `close({blackout:true})` の最後の書き込みが直前と同 ch 数の全 0 / B2 `blackoutOnClose: true` で `close()` が blackout、`close({blackout:false})` で上書き可 / B3 未送信なら 512ch 全 0 / B4 直前が全 0 なら追加書き込みなし / B5 A（書き込み中）・B（保留）・`close({blackout:true})` で A・B・全 0 の順 / B6 `hangWrite` で timeoutMs 後に resolve、close の callback は `ERR_CLOSE_TIMEOUT`（callback なしなら `error` イベント、changeOptions でも `error`）、未完了 callback は `ERR_CANCELED`、ポートは閉じる。blackout あり・なしの両方。続く OS close の失敗は cause / B7 opening / reconnecting / closed では blackout しない / B8 changeOptions が旧ポートに全 0（`blackoutOnClose: true`）/ B9 `close(cb)`・`close(opts, cb)`・`close(イベント風オブジェクト)` の解釈 / B10 close 前に drain を呼ぶ（各 write の drain の後、最後にもう 1 回）
- B11 あとから頼んだブラックアウト: `close(); close({blackout:true})`・`changeOptions(); close({blackout:true})`・`close(); open(); close({blackout:true})`・`close({blackout:false}); changeOptions()`（旧 blackoutOnClose が true）で全 0 を書く。書き込み中（`writeDelayMs`）の要求は採用、OS close 中（判断後）の要求は採用しない、open を取り消した要求は後の接続に影響しない
- C1 OS の close が 2 秒を超えたら `ERR_CLOSE_FAILED`（cause の message は `OS close did not finish within 2000 ms`）で完了し、OS close は後で終わる / C2 `dispose()` は serialport が始めた close の待ちを 1 秒で打ち切る、自分で呼んだ OS close は 2 秒で打ち切る / C3 drain が返らない（`hangDrain`）と close の `timeoutMs` で `ERR_CLOSE_TIMEOUT`、ポートは閉じる
- B12 OS close 失敗時、callback なし `close()` 2 回・`changeOptions({autoOpen:false})` + `close()` で `error` は 1 回。callback はそれぞれエラーを受け取る
- B13（Connection）shutdown のタイムアウトの後、OS close の最中に成功した write（`writeDelayMs: 500`・`closeDelayMs: 1000`・`timeoutMs: 300`）は drain しない（ログに drain がなく、閉じかけのポートに `open` 待ちのリスナーが残らない）
- LS1 `UsbProDMX.list()` がモックのポートを返す
- T1 `test/types/usage.ts`（型付きリスナー、誤引数の `@ts-expect-error`、artnet-dmx 形の 2 引数 callback、Buffer を data に、`writeTimeoutMs` と `ErrorCode.closeTimeout` の使用例）
- SM1 CJS require で export が揃う / SM2 ESM named import が通る / SM3 `dist/*.d.ts` に serialport の import がない

## A10. 実機確認手順書の項目（`docs/hardware-check.ja.md`、`examples/hardware-check.mjs` で自動化、抜線系は画面指示に従う）
1. 環境記録（OS、Node、serialport、ウィジェット型番、灯体、パス）
2. `list.mjs` 出力記録（vendorId / productId / manufacturer / serialNumber）
3. 基本出力: open → 送信で点灯、値変更に追従
4. new 直後の send で点灯（open 前保持）
5. 静止シーン 60 秒でちらつきなし（keep-alive）
6. 15ch 送信（24ch 出力）で正常。512ch との切替で乱れない
7. 連続送信: 1000 フレーム一気 + 200Hz で 10 秒。最終状態正しく遅延が残らない。`minIntervalMs: 25` でも。送信を止めた後の `close()` にかかった時間も測り、OS 側の滞留がないことを確かめる（send の callback の遅延だけでは、0.1.1 までの OS 側の滞留は見えなかった）
8. close → 即 open を 20 回、"Cannot lock port" なし
9. 同一パスへの changeOptions を 20 回、毎回同じフレームで再点灯
10. new → 即 close → new を 20 回、ロックエラーなし
11. 抜線（再接続無効）: 静止中に抜き `close {disconnected:true}` までの時間を記録。クラッシュせず `error` も出ない。検出の経路（書き込みエラーか監視タイマーか）も記録する。drain の最中の抜線が監視タイマーでしか検出されないなら、返らない drain がスレッドプールのスレッドを占有している
12. 抜線・再挿入（再接続有効）: `close` → `reconnecting` → 挿し直しで `open {reconnected:true}`、操作なしで灯りが戻る。復帰時間記録、5 回。アニメーション中にも
13. DMX ケーブルだけ抜き差しし、エラーなしで復帰
14. blackout: `close({blackout:true})` で消灯、通常 `close()` では点灯継続
15. close せずスクリプト終了時のプロセス終了挙動を記録
16. serialport 12 と 13 で項目 3・8・12
17. 30 分連続運転（40Hz アニメーション + 数回抜き差し）でメモリが増え続けない

## A11. README 目次（README.md 英語 / README.ja.md 同構成、冒頭で相互リンク）
1. 概要・対応機種（DMX USB Pro。Open DMX USB は非対応）・バッジ
2. Install（`npm install usbpro-dmx serialport`、Node 22+、serialport 12 / 13）
3. Quick start（error リスナー付き、new して即 send）
4. Finding the port（`UsbProDMX.list()`、OS ごとのパス例）
5. Options（既定値表）
6. API（send / open / close / changeOptions / getter / list）
7. Events（open / close / reconnecting / error と通知経路表）
8. Send behavior（noChange、合流と success の意味、minIntervalMs、1〜512ch と 24ch 埋め、universe は 0 のみ、callback は非同期）
9. Keep-alive and disconnect detection
10. Auto reconnect（有効化、バックオフ、注意点）
11. Closing and blackout（ウィジェットは最後のフレームを出し続ける、終了時の例）
12. Electron（Main プロセスで使う、ネイティブモジュール）
13. Differences from artnet-dmx（下表）
14. TypeScript（型 export、必要な @types/node）
15. Protocol notes（Label 6、baudRate はダミー）
16. Troubleshooting（"Cannot lock port"、Linux 権限と by-id、error リスナー。見出しと出力例は実際の出力 `UsbProDMXError: Failed to open port ...` / `Emitted 'error' event on UsbProDMX instance at:` に合わせる。`#emitSafe` が queueMicrotask で投げ直すため、Node の `Unhandled 'error' event` の行は出ない）
17. License / Changelog

### artnet-dmx との差分表（README 13 に掲載）
| 項目 | artnet-dmx | usbpro-dmx | 影響 |
|---|---|---|---|
| new 直後の send | 送れる | 送れる（open まで保持） | 同じ使い方 |
| `send({universe,data,callback})` | — | 同じ | 互換 |
| SendStatus | 3 値 | 同じ 3 値 | 互換 |
| callback 引数 | `(status, message?)` | 第 3 引数 `error?` 追加 | 上位互換 |
| callback タイミング | 検証エラー・noChange は同期 | 常に非同期 | 挙動差 |
| universe | 任意 | 0 以外は error | 挙動差（単一ポート） |
| データ長 | 512 固定 | 1〜512 | 上位互換 |
| 閉じている時の send | 無言で return | callback に error | 挙動差 |
| noChange の基準 | 前回の send | 最後に受理したフレーム、開き直しでリセット | 意図的な差（バグ修正） |
| changeOptions / close | void、束縛済み | reject しない Promise、束縛済み | 上位互換 |
| error イベント | ソケットのエラー | open 失敗・close 失敗・再接続断念。抜線は close | 意味の差 |
| 型名 | OptionsProps / SendProps | 同名（フィールドは別） | 名前は互換 |

## A12. 実装順序（コミット単位、日本語 + プレフィックス）
1. `追加: プロジェクトの雛形`（Initial commit: package.json、tsconfig 3 種、biome.json、.gitignore、.editorconfig、.node-version、LICENSE、空の index.ts、lockfile、docs/design.ja.md）
2. `追加: 公開型・enum・エラー・定数`（test/types/usage.ts 含む）
3. `追加: パケット組み立てとフレーム正規化`（P1〜P5）
4. `追加: オプションの検証とマージ`（O1〜O5）
5. `追加: テスト基盤`（vitest 設定、setup、controllable-binding、harness）
6. `追加: Connection`（合流・間引き・keep-alive・喪失処理・shutdown・dispose。S13〜S16、K 系、B 系の一部）
7. `追加: UsbProDMX のライフサイクルと send の振り分け`（L 系、S 系）
8. `追加: 自動再接続`（R 系）
9. `追加: ブラックアウトと list`（B 系、LS1）
10. `追加: スモークテストとパッケージ検査`（SM1〜SM3、publint、attw）
11. `追加: examples と実機確認手順書`
12. `追加: README（英語・日本語）と CHANGELOG`
13. `追加: CI と publish ワークフロー、dependabot`
14. ユーザー作業（初回公開。詳細は `docs/releasing.ja.md`）
    1. `npm view usbpro-dmx` が E404 になる（名前が空いている）ことを確認（GitHub リポジトリを作る前）
    2. 実機確認（`docs/hardware-check.ja.md`）
    3. CHANGELOG の 0.1.0 に日付を入れ、GitHub に push して CI が通るのを確認
    4. 手元で仮版 `0.1.0-rc.0` を `--tag next` で publish（Trusted Publisher の登録にはパッケージが registry に存在している必要があるため）
    5. 直後に Trusted Publisher を登録（Environment `npm`、Allowed actions で `npm publish` を許可）
    6. 登録から 48 時間以内に `v0.1.0` タグを push し、CI が OIDC と provenance 付きで publish（48 時間以内に最初の publish に成功しないと設定が失効する）
    7. dist-tag（`latest` が `0.1.0`）を確認し、仮版を指したまま残る `next` を `npm dist-tag rm usbpro-dmx next` で消す。仮版 `0.1.0-rc.0` を deprecate

## A13. 実装時の落とし穴
- port の `error` リスナーは外さない（未処理 error でプロセスが落ちる）
- write 失敗後の最初の `close` イベントは OS close 完了前に出る。`port.closing` で判定
- write が残っている状態で `port.close()` を呼ばない（callback が返らない経路がある）。待つか、タイムアウト後に自前で確定
- `port.drain()` は `isOpen` のときだけ
- `port.write()` の callback は OS のバッファに入った時点で返り、ウィジェットが受け取ったことは意味しない。次の write は drain の後にする（しないと OS 側に溜まる）
- write の完了を合図に始める I/O（drain）がある操作の時間上限は、`progress` でやり直せるようにする。止まっていたループが再開すると、write の完了は判定の直前のポーリングで届くが、drain は同じ周回では終わらない

## 参照
- ENTTEC DMX USB Pro API v1.44: https://cdn.enttec.com/pdf/assets/70304/70304_DMX_USB_PRO_API.pdf
- artnet-dmx: https://github.com/k28mrn/artnet-dmx
