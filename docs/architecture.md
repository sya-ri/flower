# 解析の構成

FLOWer は、ソースの検出、言語解析器、フレームワークの抽出ルール、プロトコルの接続解決、グラフの探索、HTML 出力を分けています。共通部分は、ブラウザーや HTTP の存在を前提にしません。

```text
対象ソース
    ↓
言語解析器 ── フレームワークの抽出ルール
    ↓ JSON
共通グラフ ← プロトコルの接続解決
    ├─ JSON・trace・inspect → AI / 開発者
    └─ 単一 HTML → 人
```

解析器を作る言語は自由です。利用するパーサや既存ツールの出力に合わせて選びます。TypeScript の標準解析器は Compiler API、Python の標準解析器は `ast` を使います。別プロセスの解析器には、同じ JSON プロトコルで接続します。

入口には画面、イベント、コマンド、ジョブ、初期化処理などを表せます。保存先も DB に限定せず、解析器が検出したファイルやその他のリソースを `store` にできます。API の宛先にはプロトコルを付け、HTTP 以外の RPC・IPC・メッセージングの照合規則を追加できます。

## 既存ツールから取り入れる考え方

- [Joern の CPG](https://docs.joern.io/code-property-graph/) は、複数言語の解析結果を共通グラフで扱い、追加の解析結果をレイヤーとして重ねます。FLOWer も言語解析、フレームワークの意味付け、接続解決を分けます。ただし CPG の仕様全体や、AST・制御フローの全要素を HTML に載せる構成は採用していません。
- [SCIP](https://sourcegraph.com/docs/code-navigation/writing-an-indexer) は、シンボルとソース上の出現位置を結び付けます。FLOWer も定義と呼び出し位置を分け、同じ行の複数の呼び出しを列番号で区別します。単なる参照を実際の呼び出しと見なして取り込むことは避けます。
- [Semgrep のデータフロー設計](https://docs.semgrep.dev/writing-rules/data-flow/data-flow-overview) は、解析のトレードオフと、検出できない構文による見落としを明示しています。FLOWer も未対応・曖昧・動的な呼び出しを未解決として残し、推定した接続に根拠を付けます。全実行経路を網羅した結果とは扱いません。
- [CodeGraph の CLI](https://colbymchenry.github.io/codegraph/reference/cli/) にはシンボル、呼び出し元・呼び出し先などの JSON 出力があります。既存の索引を再利用する場合は、その結果を FLOWer 形式に変換するアドオンにします。現時点で CodeGraph・SCIP・Joern の専用 importer は同梱していません。

既存ツールの結果を取り込む場合も、元のツール・解析ルール・確信度・ソース位置を保持します。索引の古さや対象チェックアウトの相違を、別の解析器の結果で隠さないことが前提です。

## 現在の解析範囲

| 解析器・ルール | 扱うもの |
| --- | --- |
| TypeScript / JavaScript | 対象ソース内の関数・メソッド・import を通した参照、コールバック・JSX の参照、構文上の処理量 |
| Web 向け TypeScript ルール | TanStack の画面・loader・server handlers、Hono / Express の静的ルート・マウント・単一ルーターを返す factory・ミドルウェア、fetch、Hono RPC、サービスバインディング、Drizzle、SQL リテラル |
| Python | 関数・メソッド・import を通した参照、FastAPI の静的ルート・include_router・Depends、httpx / requests、SQLAlchemy のモデル参照、SQL リテラル |
| HTTP resolver | 明示したサービスのアドレス、メソッド、パスとパラメータによる照合 |

GraphQL の operation と resolver、gRPC の stub と実装、生成クライアント、リフレクション、DI コンテナ、実行時に組み立てるルートなどは、それぞれに対応したルールや解析器が必要です。静的な情報だけで一意に決められない場合は、接続先を確定した辺にしません。

TypeScript は各ファイルの tsconfig を import 解決に使い、対象ソースだけを一つの compiler program に読み込みます。依存パッケージの実装や標準ライブラリ全体は解析対象に加えません。これはプロジェクトの型チェックの代替ではありません。Python は標準 AST を使う静的解析であり、型推論器や LSP と同等の名前解決は行いません。

`inspect` は処理量、入出力の依存数、クライアント側のデータ加工、サービス間の依存を返します。データ加工の存在だけで、サーバーへ移すべき処理とは判定しません。提案には、仕様・権限・性能要件などを合わせた判断が必要です。
