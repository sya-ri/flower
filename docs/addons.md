# 解析器と接続ルールの追加

共通部分はコードの入口・処理・API・保存先・外部接続のグラフを扱います。Web、iOS、Android、JVM などの知識は解析器に置きます。HTTP のルート照合も共通グラフから分離した resolver です。

## 別プロセスのアドオン

`flower.config.json` に実行ファイルと拡張子を指定します。コマンド配列はシェルを経由しません。リポジトリに書かれたコマンドを実行するため、内容を確認して `--allow-addons` を指定した場合だけ起動します。

```json
{
  "projects": [{ "root": "app", "runtime": "android", "layer": "client" }],
  "addons": [{ "id": "kotlin", "command": ["my-kotlin-analyzer"], "extensions": [".kt"] }]
}
```

標準入力には 1 個の JSON オブジェクトを渡します。

```ts
{ protocolVersion: 1, root, projects, services, files }
// files: { path, absolute, text, projectId, serviceId }[]
```

標準出力は 1 個の JSON 応答に限定し、ログは標準エラーへ書きます。

```ts
{
  protocolVersion: 1,
  analysis: {
    nodes, edges, requests, diagnostics, unresolved,
    analyzedFiles: ["app/Main.kt"]
  }
}
```

応答は [AnalysisFragment](../src/adapters/types.ts) と [共通モデル](../src/model.ts) に従います。ノード ID は応答内で一意にし、ソース位置はルートからの相対パスと 1 始まりの行番号で返します。`kind` は `screen`・`entrypoint`・`api`・`function`・`store`・`external`、`runtime` は自由な文字列です。イベント・コマンド・ライフサイクルなどの入口は `entrypoint`、関係の種類は `edges[].kind` と `evidence` で表します。

他言語・他サービスへの接続は `requests` に残せます。`protocol`・`method`・`address`・`from`・`serviceId`・`file`・`line`・`evidence` を指定し、接続先が既知なら `targetServiceId` も付けます。全解析器の終了後に照合します。未対応のプロトコルや曖昧な宛先は外部ノードと未解決理由として保持します。

起動時間は 120 秒、応答は 64 MiB を上限とします。対象コードを実行する必要はありません。アドオン自身は信頼されたプログラムとして動くため、解析対象から読み込んだコードやビルド設定を実行しない設計を推奨します。

## TypeScript からの組み込み

`LanguageAdapter` を実装して `analyze(root, { adapters: [...] })` に渡せます。`RequestResolver` を `resolvers` に渡すと、独自 RPC・IPC・メッセージングなどの宛先を共通グラフへ接続できます。特定プロトコルの接続先を一意に決められない場合は候補を確定した辺にせず、`reason` を返してください。

生成クライアント・GraphQL・gRPC などは、呼び出し側の構文だけでは実装先を決定できない場合があります。対応する解析器は、生成元の定義やスキーマと実装の対応を証拠として扱い、確定できた参照と推定による対応を区別します。
