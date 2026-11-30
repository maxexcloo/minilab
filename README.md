# Minilab

Small self-hosted tools. Each app lives in `apps/<name>` and is published at
`https://<name>.mini.excloo.com`.

## Apps

[Redlib Multi](https://redlib-multi.mini.excloo.com/) uses the shared
PocketBase service for its lists.

With the [shared Mise configuration](https://github.com/maxexcloo/dotfiles#shared-tools--tasks)
installed and `npm ci` run, use `mise run check`. For the Redlib Multi HTTP
integration tests, set `REDLIB_POCKETBASE_BINARY` and `REDLIB_NGINX_BINARY` to
the local executables before running the checks. CI supplies the pinned
runtimes.

## Add An App

For a browser-only tool, copy `templates/static` into `apps/<name>`. Rename its
Namespace together with the kustomization's `namespace`. Edit the page in `web/`
and the native deployment resources, run `mise run build`, then select the app
in `clusters/syd/kustomization.yaml`. Only add a backend if the app needs one.

| Access            | Gateway                                     | DNS                                                  |
| ----------------- | ------------------------------------------- | ---------------------------------------------------- |
| Private (default) | `private`, listener `websecure`             | Shared wildcard to SYD's private gateway             |
| Public            | `public-direct`, listener `websecuredirect` | Explicit unproxied app record managed by ExternalDNS |

Public routes need `gateway.excloo.dev/public-access: "true"` on their namespace
and route, plus `external-dns.alpha.kubernetes.io/cloudflare-proxied: "false"`.

Set the app's Homepage description, icon and `Minilab: <App>` display name on
its route. Link its safe landing page; never publish editing URLs or list
names.

## Shared PocketBase

Private apps can use `https://pocketbase.mini.excloo.com` for data and accounts.
Give each app's collections explicit access rules and allow the PocketBase
origin in that app's Content Security Policy. Keep administrator credentials
server-side. Apps can sign users in through Pocket ID using the `users`
collection and OAuth provider `oidc`. PocketBase sends account emails through
Resend.

Sign in to the [dashboard](https://pocketbase.mini.excloo.com/_/) with the
`Minilab: PocketBase` login in 1Password.

To update PocketBase, bump its image tag and update the release archive
checksums in `apps/pocketbase/checksums.txt`. Run Check on the branch to publish the image
before merging.

## Build The Interfaces

Build every app's `web/` source into its `dist/` from the repository root:

```sh
npm ci
mise run build
```

Git ignores `dist/`. Before merging, run `mise run check` and check the
page in a browser for Content Security Policy errors.

## Licence

AGPL-3.0 — see [LICENSE](LICENSE).
