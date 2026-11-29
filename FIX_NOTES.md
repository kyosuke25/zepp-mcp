# Zepp MCP セッション修正

## 変更内容と設計判断

- Worker は isolate 内のキャッシュを最大15分使い、その後は `ZEPP_SESSION` のセッションを読みます。KV には `app_token`、取得できた場合の `login_token`、`user_id`、保存時刻、検証済みのルーティング情報、既存の診断に使うプロフィール情報を保存します。KV の TTL とアプリ側の有効期間は保存から21日です。
- KV キーはアカウントのメールアドレス、デバイス UUID、ルーティング設定から導出したハッシュです。メールアドレスやパスワードの実値は KV レコードに保存しません。KV にはトークンを保管するため、アクセス権は Worker の運用担当者に限定してください。
- セッションが無い、期限切れまたは無効の場合にフルログインします。データ取得で HTTP 401 を受けた場合は、その isolate で拒否されたトークンを再採用せず、KV に新しいセッションがあれば使い、必要に応じて再ログインします。データ取得は新しいユーザー ID とルートで最大1回再試行します。HTTP 403 は上流エラーとして返します。
- 同一 isolate 内の認証処理は共有します。Workers KV の反映には時間差があるため、複数 isolate が同時に同じ古いトークンで 401 を受けた場合、再ログインが重複することがあります。KV 読み取りエラーは認証エラーとして返し、ログインを誘発しません。書き込みエラーは報告し、同一 isolate の再ログインを5分間抑制します。
- `ZEPP_DEVICE_ID` はデプロイ時に指定する固定 UUID にしました。未設定または形式不正の場合は Zepp への通信前にエラーを返します。運用側で値を一度決めて使い続けることで、KV の失効や複数 isolate の初回起動でも端末 ID が変わるのを防ぎます。
- KV から復元した認証の診断は `authentication_source: "kv_cache"` です。既存の10ツールの引数・応答構造は維持しています。

## デプロイ手順

1. 対象の Cloudflare アカウントで `npx wrangler kv namespace create ZEPP_SESSION` を実行します。出力された namespace ID を `wrangler.jsonc` の `ZEPP_SESSION` のプレースホルダ ID に設定します。
2. `node -p "crypto.randomUUID()"` で UUID を一度生成します。既存 Worker では `npx wrangler secret put ZEPP_DEVICE_ID` の対話プロンプトに入力します。再デプロイでも同じ値を使います。
3. `npx wrangler deploy` を実行します。新規 Worker の場合はシークレットを登録するために先にこのデプロイを実行し、その後に手順2と既存の `ZEPP_EMAIL`、`ZEPP_PASSWORD`、`MCP_AUTH_TOKEN` の設定を行います。

## 検証結果

| 項目 | 結果 |
| --- | --- |
| `npm run check` | 成功 |
| `npm test` | 一時ディレクトリを `XDG_CONFIG_HOME` に指定すると事前の Wrangler ドライランは成功。続く `tsx` の IPC ソケット作成が sandbox で `EPERM` となり、標準コマンドは完走できませんでした。 |
| Node テストランナーでの単体テスト | `node --import tsx --test --test-isolation=none` で Worker 統合テストを除いた8ファイルを実行し、68件成功、ローカル FIT フィクスチャ未配置で4件スキップ。KV 再利用、401 の再ログインとルート更新、403 の再ログイン抑止、固定 UUID、期限切れを確認しました。 |
| Worker 統合テスト | 同じ Node コマンドで `test/worker.test.ts` を実行。Miniflare の `127.0.0.1` 待ち受けが sandbox で `EPERM` となり、7件とも Worker の起動前に停止しました。ソケットを利用できる環境で `npm test` を再実行してください。 |

デプロイとコミットは作業範囲外です。
