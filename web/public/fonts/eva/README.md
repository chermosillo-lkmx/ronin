# Fuentes del tema EVA

Las usa `web/src/theme-eva.css`. Van dentro de la app porque la CSP de escritorio sólo permite
`font-src 'self'`, así que Google Fonts no carga. Todas son SIL Open Font License 1.1; la licencia
de cada una está junto a ella (`OFL-*.txt`).

| Archivo | Fuente | Notas |
|---|---|---|
| `barlow-condensed-500.woff2`, `-700.woff2` | Barlow Condensed | subset latino |
| `league-gothic.woff2` | League Gothic | subset latino |
| `share-tech-mono-400.ttf` | Share Tech Mono | **sin modificar**: tiene Reserved Font Name «Share», así que no se recorta |
| `shippori-mincho-b1-800.woff2` | Shippori Mincho B1 ExtraBold | subset sólo con los kanji del tema (el original pesa 15 MB) |

## Regenerar el subset de kanji

Si añades un kanji en `theme-eva.css`, agrégalo a `--text` y regenera (necesita `fonttools` y `brotli`):

```sh
curl -sSfLO https://raw.githubusercontent.com/google/fonts/main/ofl/shipporiminchob1/ShipporiMinchoB1-ExtraBold.ttf
pyftsubset ShipporiMinchoB1-ExtraBold.ttf \
  --text="作戦指揮端末接続工程管理試験記録性能監視関門審査技能体系通信回線環境設定警告緊急正常待機司令部承認要請否決可決作業中異常停止稼働状況" \
  --unicodes='U+0020-007E' --flavor=woff2 --output-file=shippori-mincho-b1-800.woff2
```
