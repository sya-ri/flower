# FLOWer

FLOW と flower を重ねた、コードの流れを調べるための解析ツールです。画面・イベント・コマンドなどの入口から、処理、API、保存先、外部システムへの依存を、ソース位置付きのグラフとして扱います。

共通モデルは言語や実行環境に依存しません。解析器が返す JSON を AI の調査に使い、人が確認する図は単一 HTML に出力します。リファクタリングの判断やドキュメントの読解は、結果を利用する AI・開発者が行います。

開発環境はプロジェクトの `mise.toml` で固定します。

```sh
mise trust
mise install
mise exec -- npm ci --ignore-scripts
mise exec -- npm run check
mise exec -- npm test
mise exec -- npm run build
```
