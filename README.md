> **移行のお知らせ**
> このリポジトリは統合モノレポ **[HockeyMotion](https://github.com/kentotanaka22209/HockeyMotion)** へ移行しました。
> 本リポジトリおよび旧URLは当面残りますが、Web PWAの最新版は **[https://kentotanaka22209.github.io/HockeyMotion/](https://kentotanaka22209.github.io/HockeyMotion/)** を、ソースコードや更新情報は **[HockeyMotion](https://github.com/kentotanaka22209/HockeyMotion)** をご利用ください（iOS `.ipa`はGitHub Releases、1セルColabも同梱）。

# Hockey Motion — 1タップ最速版 PWA（ルートA）

ColabもGoogle Drive転送も不要。**スマホ・iPadのブラウザで練習動画を選ぶだけ（1タップ）**で、100%端末ローカル解析し、その場でプロのお手本や過去の自分と比較できる完全無料・オフライン対応PWAです。

- **アプリURL（iPhone / iPad / PC からそのまま起動＆ホーム画面追加可）**:  
  https://kentotanaka22209.github.io/hockey-motion-pwa/
- **高精度Colab版（ルートB・プロお手本生成用）**:  
  https://github.com/kentotanaka22209/hockey-motion-analyzer

---

## 使い方（1タップ完結）

1. スマホ（iOS Safari / Android Chrome）で [アプリURL](https://kentotanaka22209.github.io/hockey-motion-pwa/) を開きます。
   - **ホーム画面に追加** しておくと、リンクや公園など電波の悪い場所でもオフラインで起動できます。
2. サーフェス（`自動` / `インライン緑` / `インライン橙` / `氷上黒`）を選び、右上の **「動画を選ぶ」** から10〜20秒の練習動画を選択します。
3. 端末内で自動解析（480px縮小・30fps間引き・Web Worker並列処理）が走り、完了すると即座に以下を確認できます：
   - **Overlay / Side-by-Side 同期再生**: 自分の動画の上に骨盤基準でサイズ合わせしたプロ骨格を重ね描き（0.25x / 0.5x / 1.0x スロー・1フレームコマ送り対応）。
   - **ワンタップパック補正（🎯 パック補正）**: 背景と色が被ってパック追跡が外れた場合、動画上のパックを1回タップするだけでそのHSV色と位置に即再ロックします。
   - **診断サマリー / 波形グラフ / 練習ログ（IndexedDB）**: 過去の練習記録を軽量JSONのみで端末保存し、「1週間前の自分」ともDTW同期比較できます。

---

## ルートBとのデータ互換性

内蔵しているプロお手本テンプレート（`templates/pro/*.json`）および書き出しJSONは、ルートB（`hockey-motion-analyzer`）と共通スキーマ（`route-ab-shared-v1`）です。ルートBの `02_build_pro_template.ipynb` で作成したカスタムお手本JSONを、右上の **「+JSON」** から1タップで読み込んで比較できます。

---

## テスト

```bash
node --test tests/worker.test.mjs
```
