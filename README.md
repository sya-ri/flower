# FLOWer

FLOW と flower を重ねた、コードの流れを調べるための解析ツールです。画面・イベント・コマンドなどの入口から、処理、API、保存先、外部システムへの依存を、ソース位置付きのグラフとして扱います。

共通モデルは言語や実行環境に依存しません。解析器が返す JSON を AI の調査に使い、人が確認する図は単一 HTML に出力します。リファクタリングの判断やドキュメントの読解は、結果を利用する AI・開発者が行います。

## 使い方

開発環境はプロジェクトの `mise.toml` で固定します。

```sh
mise trust
mise install
mise exec -- npm ci --ignore-scripts
mise exec -- npm run check
mise exec -- npm test
mise exec -- npm run build
```

```sh
mise exec -- node dist/cli.js analyze /path/to/project --out output/project.html
mise exec -- node dist/cli.js analyze /path/to/project --out output/details.html --details
mise exec -- node dist/cli.js inspect output/project.json
mise exec -- node dist/cli.js trace output/project.json 'node-id' --direction down
```

`analyze` は HTML と、同名の JSON を生成します。`--json` で JSON の保存先を指定できます。保存済みの JSON から HTML を作り直す場合は `render snapshot.json --out report.html` を使います。

通常版にはソース本文を同梱しません。`--details` を付けた場合だけ解析済みファイルの本文を HTML・JSON に含めます。HTML は外部への通信なしで開けます。ホバーで経路を強調し、クリックで固定、Escape で解除します。下部の詳細では定義と呼び出し箇所を確認できます。

標準解析器は TypeScript / JavaScript と Python です。Python を解析する場合は Python 3.12 以降が必要です。iOS・Android・Minecraft などに固有の解析は、それに対応する [アドオン](docs/addons.md) を追加します。標準で全プラットフォームを解析できるわけではありません。

## プロジェクトとサービス

`package.json`・`pyproject.toml`・Gradle などのマーカーからコードのプロジェクトを検出します。配置や公開アドレスが異なるサービスは、対象ルートの `flower.config.json` に指定します。

```json
{
  "projects": [{ "root": "mobile", "runtime": "android", "layer": "client" }],
  "services": [
    { "name": "catalog-api", "root": "services/catalog", "addresses": { "http": ["https://catalog.example"] } },
    { "name": "status-api", "root": "services/status", "bindings": ["STATUS"] }
  ],
  "exclude": ["generated/**"]
}
```

Git の管理対象と、ignore されていないファイルを読み取ります。Git のないディレクトリでは標準の除外規則で走査します。依存パッケージ・ビルド成果物・テスト・Storybook のソースは既定で除外します。テストも含める場合は `includeTests: true` を指定します。1 MiB を超えるソース、未対応の拡張子、構文エラー、未解決の呼び出しは JSON の診断・解析範囲で確認できます。

検出した関係は静的な依存候補です。動的な呼び出しや曖昧な接続先は未解決として残します。対応範囲・制約・既存解析ツールから取り入れた設計は [解析の構成](docs/architecture.md) を参照してください。

## 開発と配布

```sh
mise exec -- npm run check
mise exec -- npm test
mise exec -- npm run build
mise exec -- npm run test:browser
mise exec -- npm pack
```

ブラウザーテストは Google Chrome を使います。npm パッケージには CLI、表示アセット、アドオンと型定義を含み、解析対象プロジェクトや生成レポートは含めません。ローカル検証用の private パッケージであり、npm レジストリには未公開です。
