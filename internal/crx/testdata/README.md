# testdata

`chrome-packed.crx` was produced by Google Chrome 148.0.7778.178 on 2026-09-20:

```sh
google-chrome --pack-extension=ext --pack-extension-key=throwaway.pem
```

The extension inside is two files and does nothing. Its signing key was
generated for this fixture and thrown away, so the extension id it derives,
`dcekckljlhgdfdoapnigdjoboocflhbl`, belongs to nothing and nobody can sign an
update for it.

It is here so the reader in this package is tested against bytes Chrome
actually wrote, rather than only against bytes this package wrote.
