# Minilab

- Put each app in `apps/<name>` with browser source in `web/` (built into
  untracked `dist/`), an optional `server.mjs`, `deploy.yaml` and
  `kustomization.yaml`. Apps share the root `package.json`, `vite.config.ts` and
  `ui/`; add no per-app package, Dockerfile or Mise task. Enable deployed apps
  in `clusters/syd/kustomization.yaml` (Kubelab reconciles only `clusters/syd`).
- Match each app's `Namespace` name and `kustomization.yaml` `namespace`, and
  include `components/app`. Use `app` as the placeholder `HelmRelease` and
  `NetworkPolicy` name so `components/app` derives names and the
  `<name>.mini.excloo.com` hostname.
- Kubelab's `minilab` Flux Kustomization confines Minilab to namespaces it
  creates (with restricted Pod Security), places every `HelmRelease` on
  `node.excloo.dev/network: external` nodes (`local-path` PVs stay bound to
  their node), restricts `ExternalSecret`s to `onepassword` items titled
  `Minilab: <App>`, and supplies shared `postBuild` variables from Kubelab's
  `apps/overlays/syd/minilab.yaml` and `apps/base/minilab/kustomization.yaml`.
  Disable Flux substitution on code ConfigMaps, and treat empty substitutions as
  missing.
- Build app UIs with Mantine through `ui/mount.tsx` and `ui/Shell.tsx`; override
  theme settings in `ui/theme.ts` and leave `ui/vendor/mantinehub/` unmodified.
  Put `app.js` in the `script` ConfigMap and the remaining built files in
  `source` (mounted by `subPath`), and replace `%STYLE_NONCE%` per request in
  the HTML and CSP `style-src`.
- Preserve deployed namespaces, release names, PVCs and URLs during cleanups.
  SQLite apps use 1 replica with `Recreate` and consistent backups (see
  `apps/pocketbase`). Publish a custom image's exact tag before merging a
  manifest that references it.
- Pushing to `main` publishes the repo and built bundles to
  `oci://ghcr.io/maxexcloo/minilab:main` for Flux. Verify locally with
  `mise run check`.
