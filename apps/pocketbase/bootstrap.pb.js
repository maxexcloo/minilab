onBootstrap((event) => {
  const required = (name) => {
    const value = $os.getenv(name);
    if (!value) throw new Error(`${name} is required.`);
    return value;
  };
  const backups = {
    cron: "24 18 * * *", // UTC
    cronMaxKeep: 14,
  };
  const s3 = {
    accessKey: required("POCKETBASE_BACKUP_ACCESS_KEY"),
    bucket: required("POCKETBASE_BACKUP_BUCKET"),
    enabled: true,
    endpoint: required("POCKETBASE_BACKUP_ENDPOINT"),
    forcePathStyle: true,
    region: "us-east-1",
    secret: required("POCKETBASE_BACKUP_SECRET"),
  };
  const smtp = {
    enabled: true,
    host: required("POCKETBASE_SMTP_HOST"),
    password: required("POCKETBASE_SMTP_PASSWORD"),
    port: Number(required("POCKETBASE_SMTP_PORT")),
    tls: true,
    username: "resend",
  };
  const meta = {
    appName: "Minilab",
    appURL: required("POCKETBASE_PUBLIC_URL"),
    senderAddress: required("POCKETBASE_SMTP_FROM"),
    senderName: "Minilab",
  };
  const issuer = required("POCKETBASE_OIDC_ISSUER").replace(/\/$/, "");
  const internal = required("POCKETBASE_OIDC_INTERNAL_URL").replace(/\/$/, "");
  const oidc = {
    authURL: `${issuer}/authorize`,
    clientId: required("POCKETBASE_OIDC_CLIENT_ID"),
    clientSecret: required("POCKETBASE_OIDC_CLIENT_SECRET"),
    displayName: "Pocket ID",
    name: "oidc",
    pkce: true,
    tokenURL: `${internal}/api/oidc/token`,
    userInfoURL: `${internal}/api/oidc/userinfo`,
  };
  const createRule = "@request.context = 'oauth2'";
  // PocketBase exposes PKCE as a boxed boolean.
  const matches = (current, expected) =>
    current &&
    Object.entries(expected).every(([field, value]) => String(current[field]) === String(value));

  event.next();

  const installer = "__pbinstaller@example.com";
  const admins = event.app.findRecordsByFilter("_superusers", "email != {:installer}", "", 1, 0, {
    installer,
  });
  if (!admins.length) {
    const admin = new Record(event.app.findCollectionByNameOrId("_superusers"));
    admin.setEmail(required("POCKETBASE_ADMIN_EMAIL"));
    admin.setPassword(required("POCKETBASE_ADMIN_PASSWORD"));
    event.app.save(admin);
  }

  event.app.runInTransaction((app) => {
    const settings = app.settings();
    if (
      !matches(settings.backups, backups) ||
      !matches(settings.backups.s3, s3) ||
      !matches(settings.smtp, smtp) ||
      !matches(settings.meta, meta)
    ) {
      Object.assign(settings.backups, backups);
      Object.assign(settings.backups.s3, s3);
      Object.assign(settings.smtp, smtp);
      Object.assign(settings.meta, meta);
      app.save(settings);
    }

    const users = app.findCollectionByNameOrId("users");
    const providers = Array.from(users.oauth2.providers || []);
    const index = providers.findIndex((provider) => provider.name === oidc.name);
    if (
      users.oauth2.enabled &&
      String(users.createRule) === createRule &&
      matches(providers[index], oidc)
    )
      return;

    if (index === -1) providers.push(oidc);
    else providers[index] = { ...oidc, extra: providers[index].extra };
    unmarshal({ createRule, oauth2: { enabled: true, providers } }, users);
    app.save(users);
  });
});

routerAdd("GET", "/{$}", (event) => event.redirect(302, "/_/"));
