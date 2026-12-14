# Vendored Libraries

## Markdown parser

`markdown-it-15.0.3.js.gz` contains the browser bundle from the official [markdown-it 15.0.3 package](https://www.npmjs.com/package/markdown-it/v/15.0.3). The Sidecar panel decompresses it once at startup and uses its tokens to build the reply DOM.

To rebuild, unpack `npm pack markdown-it@15.0.3`, remove the final source map directive from `package/dist/browser/markdown-it.umd.min.js` and gzip with level 9 and a zero timestamp. `markdown-it.LICENSE` includes the browser bundle's dependency notices.

SHA-256 of the checked-in gzip:

```text
cbdb91acdc5de77e834ee193cda6c73693a15aebb4c7d42c0eba6c8d955573d0  markdown-it-15.0.3.js.gz
```
